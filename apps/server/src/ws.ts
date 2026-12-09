// @effect-diagnostics nodeBuiltinImport:off -- Reads the raw upgrade request's headers.
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import {
  PROTOCOL_VERSION_QUERY_PARAM,
  STARTER_PROTOCOL_VERSION,
  WS_METHODS,
  WS_PATH,
  WsRpcGroup,
  type AuthSessionId,
  type ServerConfigStreamEvent,
} from "@starter/contracts";
import {
  parseSocketAckWindow,
  SOCKET_ACK_WINDOW_QUERY_PARAM,
  SOCKET_FRAME_PARTS_QUERY_PARAM,
  splitLargeSocketFrames,
} from "@starter/shared/socketFrameParts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as ErrorReporter from "effect/ErrorReporter";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import { dieInternal, failEnvironmentAuthInvalid } from "./auth/http.ts";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import * as DefectReporter from "./defectReporter.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as NotesService from "./notes/NotesService.ts";
import { RpcInstrumentation, rpcInstrumentationLayer } from "./observability/RpcInstrumentation.ts";
import { withOutputWindow } from "./outputWindow.ts";
import type { PersistenceError } from "./persistence/Errors.ts";
import { requestUrl } from "./requestUrl.ts";
import { rpcInitialItems } from "./rpcInitialItems.ts";
import { withSocketHeartbeat } from "./socketHeartbeat.ts";
import packageJson from "../package.json" with { type: "json" };

// Default socket-level Defect frames end every pending client request.
const WS_RPC_SERVER_OPTIONS = {
  disableTracing: true,
  disableFatalDefects: true,
} as const;

// Middleware added later wraps middleware added earlier, so instrumentation wraps authorization.
const ServerWsRpcGroup = WsRpcGroup.middleware(RpcInstrumentation);

const hasCompatibleProtocol = (url: URL) =>
  url.searchParams.get(PROTOCOL_VERSION_QUERY_PARAM) === String(STARTER_PROTOCOL_VERSION);

/** Ends an RPC call whose storage failed; the failure itself is logged, not sent. */
class RpcInternalError extends Schema.TaggedError<
  RpcInternalError,
  { readonly brand: unique symbol }
>()("RpcInternalError", {}) {
  override readonly [ErrorReporter.ignore] = true;

  override get message(): string {
    return "The server could not complete this request.";
  }
}

// The RPC contract has no internal error type, and a defect's message and cause reach the client,
// so the SQLite condition stays in the server log.
const dieWithoutStorageDetail = (error: PersistenceError) =>
  Effect.logError("An RPC storage operation failed.", { cause: error }).pipe(
    Effect.andThen(Effect.die(new RpcInternalError())),
  );

const storageDefects = {
  PersistenceSqlError: dieWithoutStorageDetail,
  PersistenceDecodeError: dieWithoutStorageDetail,
};

const streamStorageDefects = {
  PersistenceSqlError: (error: PersistenceError) =>
    Stream.fromEffect(dieWithoutStorageDetail(error)),
  PersistenceDecodeError: (error: PersistenceError) =>
    Stream.fromEffect(dieWithoutStorageDetail(error)),
};

const makeHandlers = (input: {
  readonly sessionId: AuthSessionId;
  readonly configEvent: ServerConfigStreamEvent;
  readonly notes: NotesService.NotesServiceShape;
  readonly auth: EnvironmentAuth.EnvironmentAuthShape;
}) =>
  ServerWsRpcGroup.toLayer({
    [WS_METHODS.serverProbe]: () =>
      Effect.map(DateTime.now, (now) => ({ serverTime: DateTime.formatIso(now) })),
    [WS_METHODS.subscribeServerConfig]: () =>
      rpcInitialItems([input.configEvent]).pipe(Stream.concat(Stream.never)),
    [WS_METHODS.subscribeAuthAccess]: () => input.auth.streamAccess(input.sessionId),
    [WS_METHODS.notesList]: () => input.notes.list.pipe(Effect.catchTags(storageDefects)),
    [WS_METHODS.notesCreate]: (payload) =>
      input.notes.create(payload).pipe(Effect.catchTags(storageDefects)),
    [WS_METHODS.notesUpdate]: (payload) =>
      input.notes.update(payload).pipe(Effect.catchTags(storageDefects)),
    [WS_METHODS.notesDelete]: ({ id }) =>
      input.notes.delete(id).pipe(Effect.catchTags(storageDefects)),
    [WS_METHODS.notesSubscribe]: () =>
      input.notes.subscribe.pipe(Stream.catchTags(streamStorageDefects)),
  });

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;
    const notes = yield* NotesService.NotesService;
    const { descriptor } = yield* ServerEnvironment.ServerEnvironment;
    const configEvent: ServerConfigStreamEvent = {
      version: 1,
      type: "snapshot",
      config: {
        environment: descriptor,
        auth: auth.descriptor,
        version: packageJson.version,
        startedAt: DateTime.formatIso(yield* DateTime.now),
      },
    };

    return HttpRouter.add(
      "GET",
      WS_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = requestUrl(request);
        if (Option.isNone(url) || !hasCompatibleProtocol(url.value)) {
          return HttpServerResponse.jsonUnsafe(
            {
              code: "protocol_incompatible",
              message: `Update this client to one that speaks protocol ${STARTER_PROTOCOL_VERSION}.`,
              protocolVersion: STARTER_PROTOCOL_VERSION,
            },
            { status: 426 },
          );
        }
        const session = yield* auth.authenticateWebSocketUpgrade(request).pipe(
          Effect.catchTags({
            EnvironmentAuthCredentialError: (error) => failEnvironmentAuthInvalid(error.reason),
            EnvironmentAuthInternalError: dieInternal,
          }),
        );
        // The desktop connects to its own backend; compression only costs CPU on loopback.
        if (session.subject === "desktop-bootstrap") {
          delete NodeHttpServerRequest.toIncomingMessage(request).headers[
            "sec-websocket-extensions"
          ];
        }
        const ackWindow = parseSocketAckWindow(
          url.value.searchParams.get(SOCKET_ACK_WINDOW_QUERY_PARAM),
        );
        const rpcHttpEffect = yield* Effect.gen(function* () {
          const { protocol, httpEffect } = yield* RpcServer.makeProtocolWithHttpEffectWebsocket;
          yield* RpcServer.make(ServerWsRpcGroup, WS_RPC_SERVER_OPTIONS).pipe(
            Effect.provideService(RpcServer.Protocol, withOutputWindow(protocol, { ackWindow })),
            Effect.provide(
              Layer.merge(RpcAuthorization.layer(session.scopes), rpcInstrumentationLayer),
            ),
            Effect.forkScoped,
          );
          return httpEffect;
        }).pipe(
          Effect.provide(
            makeHandlers({ sessionId: session.sessionId, configEvent, notes, auth }).pipe(
              Layer.provideMerge(RpcSerialization.layerJson),
              // Handler-context reporters see only request defects, not server-wide defects.
              Layer.provide(DefectReporter.layer),
            ),
          ),
        );
        const splitFrames = url.value.searchParams.has(SOCKET_FRAME_PARTS_QUERY_PARAM);
        const framedRpcHttpEffect = rpcHttpEffect.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            // The RPC server upgrades the request itself, so its socket is wrapped through the
            // request it reads.
            Object.create(request, {
              upgrade: {
                value: Effect.map(request.upgrade, (socket) =>
                  withSocketHeartbeat(splitFrames ? splitLargeSocketFrames(socket) : socket),
                ),
              },
            }),
          ),
        );
        // Revoking or expiring the session closes its open sockets.
        return yield* Effect.acquireUseRelease(
          sessions.markConnected(session.sessionId),
          () =>
            Effect.raceFirst(
              framedRpcHttpEffect,
              sessions
                .awaitInvalidation(session.sessionId)
                .pipe(
                  Effect.as(HttpServerResponse.empty()),
                  Effect.catchTags({ SessionStoreError: dieInternal }),
                ),
            ),
          () => sessions.markDisconnected(session.sessionId),
        );
      }).pipe(Effect.catchTags({ EnvironmentAuthInvalidError: HttpServerRespondable.toResponse })),
    );
  }),
);
