import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  type AuthScopes,
  EnvironmentHttpApi,
  type NotesStreamEvent,
  STARTER_PROTOCOL_VERSION,
  WS_METHODS,
  WS_PATH,
  WsRpcGroup,
} from "@starter/contracts";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Schedule from "effect/Schedule";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ServerConfig from "./config.ts";
import { layerServer } from "./server.ts";
import { resolveListeningOrigin } from "./startupAccess.ts";

const layer = layerServer.pipe(
  Layer.provideMerge(ServerConfig.layerTest()),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
);

const httpApi = Effect.flatMap(resolveListeningOrigin, (baseUrl) =>
  HttpApiClient.make(EnvironmentHttpApi, { baseUrl }),
);

const signIn = Effect.fn("test.signIn")(function* (credential: string) {
  const api = yield* httpApi;
  const result = yield* api.auth.bootstrap({
    payload: { credential, sessionMethod: "bearer-session-token" },
  });
  assert.strictEqual(result.sessionMethod, "bearer-session-token");
  const token = result.sessionMethod === "bearer-session-token" ? result.sessionToken : undefined;
  return {
    sessionId: result.sessionId,
    authorization: `Bearer ${token === undefined ? "" : Redacted.value(token)}`,
  };
});

const signInOwner = Effect.gen(function* () {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const pairingUrl = yield* auth.issueStartupPairingUrl(yield* resolveListeningOrigin);
  return yield* signIn(new URLSearchParams(new URL(pairingUrl).hash.slice(1)).get("token") ?? "");
});

const signInClient = Effect.fn("test.signInClient")(function* (
  owner: { readonly authorization: string },
  scopes: AuthScopes,
) {
  const api = yield* httpApi;
  const link = yield* api.auth.createPairingLink({
    headers: { authorization: owner.authorization },
    payload: { scopes },
  });
  return yield* signIn(Redacted.value(link.credential));
});

const socketUrl = Effect.fn("test.socketUrl")(function* (session: {
  readonly authorization: string;
}) {
  const api = yield* httpApi;
  const { ticket } = yield* api.auth.wsTicket({
    headers: { authorization: session.authorization },
  });
  const url = new URL(WS_PATH, yield* resolveListeningOrigin);
  url.protocol = "ws:";
  url.searchParams.set("wsTicket", Redacted.value(ticket));
  return url.toString();
});

// Built into the caller's scope: the socket must outlive the effect that makes the client.
const connect = Effect.fn("test.connect")(function* (url: string) {
  const protocol = yield* Layer.build(
    RpcClient.layerProtocolSocket({
      retryTransientErrors: false,
      retryPolicy: Schedule.recurs(0),
    }).pipe(
      Layer.provide(Socket.layerWebSocket(url)),
      Layer.provide(Layer.mergeAll(NodeWS.layerWebSocketConstructor, RpcSerialization.layerJson)),
    ),
  );
  return yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
});

it.live("an owner reads server state and edits notes over the socket", () =>
  Effect.gen(function* () {
    const client = yield* connect(yield* socketUrl(yield* signInOwner));

    const probe = yield* client[WS_METHODS.serverProbe]({});
    const config = yield* client[WS_METHODS.serverGetConfig]({});
    const created = yield* client[WS_METHODS.notesCreate]({ title: "Groceries" });
    const updated = yield* client[WS_METHODS.notesUpdate]({ id: created.id, pinned: true });
    const listed = yield* client[WS_METHODS.notesList]({});
    yield* client[WS_METHODS.notesDelete]({ id: created.id });
    const afterDelete = yield* client[WS_METHODS.notesList]({});

    assert.isDefined(probe.serverTime);
    assert.strictEqual(config.environment.protocolVersion, STARTER_PROTOCOL_VERSION);
    assert.isTrue(config.auth.sessionMethods.includes("bearer-session-token"));
    assert.isTrue(updated.pinned);
    assert.deepStrictEqual(
      listed.map((note) => note.title),
      ["Groceries"],
    );
    assert.deepStrictEqual(afterDelete, []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("a note created on one socket is pushed to a subscriber on another", () =>
  Effect.gen(function* () {
    const owner = yield* signInOwner;
    const subscriber = yield* connect(yield* socketUrl(owner));
    const writer = yield* connect(yield* socketUrl(owner));
    const snapshotSeen = yield* Deferred.make<void>();
    const events = yield* subscriber[WS_METHODS.notesSubscribe]({}).pipe(
      Stream.tap((event) =>
        event.type === "snapshot" ? Deferred.succeed(snapshotSeen, undefined) : Effect.void,
      ),
      Stream.take(2),
      Stream.runCollect,
      Effect.forkScoped,
    );
    yield* Deferred.await(snapshotSeen);

    const created = yield* writer[WS_METHODS.notesCreate]({ title: "Shared" });
    const [snapshot, pushed] = yield* Fiber.join(events);

    assert.deepStrictEqual(snapshot, { type: "snapshot", revision: 0, notes: [] });
    assert.deepStrictEqual(pushed, {
      type: "upserted",
      revision: 1,
      note: created,
    } satisfies NotesStreamEvent);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("a read-only client can read notes but not write them", () =>
  Effect.gen(function* () {
    const reader = yield* signInClient(yield* signInOwner, ["app:read"]);
    const client = yield* connect(yield* socketUrl(reader));

    const listed = yield* client[WS_METHODS.notesList]({});
    const error = yield* Effect.flip(client[WS_METHODS.notesCreate]({ title: "Denied" }));

    assert.deepStrictEqual(listed, []);
    assert.deepStrictEqual(
      {
        tag: error._tag,
        scope: error._tag === "EnvironmentAuthorizationError" && error.requiredScope,
      },
      { tag: "EnvironmentAuthorizationError", scope: "app:write" },
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("revoking a session closes its open socket", () =>
  Effect.gen(function* () {
    const owner = yield* signInOwner;
    const device = yield* signInClient(owner, ["app:read", "app:write"]);
    const client = yield* connect(yield* socketUrl(device));
    yield* client[WS_METHODS.serverProbe]({});
    const subscription = yield* client[WS_METHODS.notesSubscribe]({}).pipe(
      Stream.runDrain,
      Effect.exit,
      Effect.forkScoped,
    );

    const api = yield* httpApi;
    yield* api.auth.revokeSession({
      headers: { authorization: owner.authorization },
      payload: { sessionId: device.sessionId },
    });
    const ended = yield* Fiber.join(subscription);

    assert.isTrue(Exit.isFailure(ended));
    assert.strictEqual(
      Exit.isFailure(ended)
        ? Cause.findErrorOption(ended.cause).pipe(
            Option.map((e) => e._tag),
            Option.getOrUndefined,
          )
        : undefined,
      "RpcClientError",
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
