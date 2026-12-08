// @effect-diagnostics nodeBuiltinImport:off -- Reads the raw upgrade request's headers.
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import {
  STARTER_PROTOCOL_VERSION,
  WS_METHODS,
  WS_PATH,
  WsRpcGroup,
  type AuthSessionId,
  type ServerConfig as ServerConfigPayload,
  type ServerConfigStreamEvent,
  type ServerLifecycleStreamEvent,
} from "@starter/contracts";
import {
  parseSocketAckWindow,
  SOCKET_ACK_WINDOW_QUERY_PARAM,
  SOCKET_FRAME_PARTS_QUERY_PARAM,
  splitLargeSocketFrames,
} from "@starter/shared/socketFrameParts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Stream from "effect/Stream";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import { failEnvironmentAuthInvalid } from "./auth/http.ts";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as NotesService from "./notes/NotesService.ts";
import { withOutputWindow } from "./outputWindow.ts";
import type { PersistenceError } from "./persistence/Errors.ts";
import { requestUrl } from "./requestUrl.ts";
import { rpcInitialItems } from "./rpcInitialItems.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import { withSocketHeartbeat } from "./socketHeartbeat.ts";
import packageJson from "../package.json" with { type: "json" };

/** Optional on the upgrade URL; a client that sends it learns about a mismatch before any RPC. */
export const PROTOCOL_VERSION_QUERY_PARAM = "protocolVersion";

// Default socket-level Defect frames end every pending client request.
export const WS_RPC_SERVER_OPTIONS = {
  disableTracing: true,
  disableFatalDefects: true,
} as const;

const hasCompatibleProtocol = (url: URL) => {
  const presented = url.searchParams.get(PROTOCOL_VERSION_QUERY_PARAM);
  return presented === null || presented === String(STARTER_PROTOCOL_VERSION);
};

// The RPC contract has no internal error type; a storage failure ends the call as a defect.
const persistenceDefects = {
  PersistenceSqlError: (error: PersistenceError) => Effect.die(error),
  PersistenceDecodeError: (error: PersistenceError) => Effect.die(error),
};

const makeHandlers = (input: {
  readonly sessionId: AuthSessionId;
  readonly config: ServerConfigPayload;
  readonly notes: NotesService.NotesServiceShape;
  readonly lifecycle: ServerLifecycleEvents.ServerLifecycleEvents["Service"];
  readonly auth: EnvironmentAuth.EnvironmentAuthShape;
}) =>
  WsRpcGroup.toLayer({
    [WS_METHODS.serverProbe]: () =>
      Effect.map(DateTime.now, (now) => ({ serverTime: DateTime.formatIso(now) })),
    [WS_METHODS.serverGetConfig]: () => Effect.succeed(input.config),
    // The configuration is fixed for the life of the process, so no update ever follows.
    [WS_METHODS.subscribeServerConfig]: () =>
      rpcInitialItems<ServerConfigStreamEvent>([
        { version: 1, type: "snapshot", config: input.config },
      ]).pipe(Stream.concat(Stream.never)),
    [WS_METHODS.subscribeServerLifecycle]: () =>
      Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* input.lifecycle.subscribe;
          const snapshot = yield* input.lifecycle.snapshot;
          const replay = [...snapshot.events].sort((left, right) => left.sequence - right.sequence);
          return rpcInitialItems<ServerLifecycleStreamEvent>(replay).pipe(
            Stream.concat(
              Stream.fromSubscription(subscription).pipe(
                Stream.filter((event) => event.sequence > snapshot.sequence),
              ),
            ),
          );
        }),
      ),
    [WS_METHODS.subscribeAuthAccess]: () => input.auth.streamAccess(input.sessionId),
    [WS_METHODS.notesList]: () => input.notes.list.pipe(Effect.catchTags(persistenceDefects)),
    [WS_METHODS.notesCreate]: (payload) =>
      input.notes.create(payload).pipe(Effect.catchTags(persistenceDefects)),
    [WS_METHODS.notesUpdate]: (payload) =>
      input.notes.update(payload).pipe(Effect.catchTags(persistenceDefects)),
    [WS_METHODS.notesDelete]: ({ id }) =>
      input.notes.delete(id).pipe(Effect.catchTags(persistenceDefects)),
    [WS_METHODS.notesSubscribe]: () => input.notes.subscribe.pipe(Stream.orDie),
  });

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;
    const notes = yield* NotesService.NotesService;
    const lifecycle = yield* ServerLifecycleEvents.ServerLifecycleEvents;
    const { descriptor } = yield* ServerEnvironment.ServerEnvironment;
    const config: ServerConfigPayload = {
      environment: descriptor,
      auth: auth.descriptor,
      version: packageJson.version,
      startedAt: DateTime.formatIso(yield* DateTime.now),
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
            EnvironmentAuthInternalError: Effect.die,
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
          yield* RpcServer.make(WsRpcGroup, WS_RPC_SERVER_OPTIONS).pipe(
            Effect.provideService(RpcServer.Protocol, withOutputWindow(protocol, { ackWindow })),
            Effect.provide(RpcAuthorization.layer(session.scopes)),
            Effect.forkScoped,
          );
          return httpEffect;
        }).pipe(
          Effect.provide(
            makeHandlers({ sessionId: session.sessionId, config, notes, lifecycle, auth }).pipe(
              Layer.provideMerge(RpcSerialization.layerJson),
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
                  Effect.catchTags({ SessionStoreError: Effect.die }),
                ),
            ),
          () => sessions.markDisconnected(session.sessionId),
        );
      }).pipe(Effect.catchTags({ EnvironmentAuthInvalidError: HttpServerRespondable.toResponse })),
    );
  }),
);
