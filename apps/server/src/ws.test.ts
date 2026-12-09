import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  AUTH_HTTP_PATHS,
  type AuthScopes,
  EnvironmentHttpApi,
  PROTOCOL_VERSION_QUERY_PARAM,
  STARTER_PROTOCOL_VERSION,
  WS_METHODS,
  WS_PATH,
  WS_TICKET_QUERY_PARAM,
  WsRpcGroup,
} from "@starter/contracts";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import * as ServerConfig from "./config.ts";
import { layerServer } from "./server.ts";
import { resolveListeningOrigin } from "./startupAccess.ts";

const layerHost = ServerConfig.layerTest().pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
);

const layer = layerServer.pipe(Layer.provideMerge(layerHost));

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
  url.searchParams.set(WS_TICKET_QUERY_PARAM, Redacted.value(ticket));
  url.searchParams.set(PROTOCOL_VERSION_QUERY_PARAM, String(STARTER_PROTOCOL_VERSION));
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
    const [configEvent] = yield* client[WS_METHODS.subscribeServerConfig]({}).pipe(
      Stream.take(1),
      Stream.runCollect,
    );
    const created = yield* client[WS_METHODS.notesCreate]({ title: "Groceries" });
    const updated = yield* client[WS_METHODS.notesUpdate]({ id: created.note.id, pinned: true });
    const listed = yield* client[WS_METHODS.notesList]({});
    const deleted = yield* client[WS_METHODS.notesDelete]({ id: created.note.id });
    const afterDelete = yield* client[WS_METHODS.notesList]({});

    assert.isDefined(probe.serverTime);
    assert.strictEqual(configEvent?.config.environment.protocolVersion, STARTER_PROTOCOL_VERSION);
    assert.deepStrictEqual([created.revision, updated.revision], [1, 2]);
    assert.isTrue(updated.note.pinned);
    assert.deepStrictEqual(deleted, { type: "deleted", revision: 3, id: created.note.id });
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
    assert.deepStrictEqual(pushed, created);
    assert.strictEqual(created.revision, 1);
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

it.live("a cookie from a foreign origin cannot open a socket", () =>
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const origin = yield* resolveListeningOrigin;
    const pairingUrl = yield* auth.issueStartupPairingUrl(origin);
    const credential = new URLSearchParams(new URL(pairingUrl).hash.slice(1)).get("token") ?? "";
    const signedIn = yield* HttpClient.execute(
      HttpClientRequest.post(new URL(AUTH_HTTP_PATHS.bootstrap, origin)).pipe(
        HttpClientRequest.bodyJsonUnsafe({ credential, sessionMethod: "browser-session-cookie" }),
      ),
    );
    const cookie = (signedIn.headers["set-cookie"] ?? "").split(";")[0] ?? "";

    const upgradeUrl = new URL(WS_PATH, origin);
    upgradeUrl.searchParams.set(PROTOCOL_VERSION_QUERY_PARAM, String(STARTER_PROTOCOL_VERSION));
    const upgrade = yield* HttpClient.get(upgradeUrl, {
      headers: { cookie, origin: "https://attacker.example" },
    });

    assert.strictEqual(upgrade.status, 401);
  }).pipe(Effect.provide(layer)),
);

it.live.each([
  { name: "missing", version: undefined },
  { name: "unsupported", version: String(STARTER_PROTOCOL_VERSION + 1) },
])("an upgrade with a $name protocol version is refused with 426", ({ version }) =>
  Effect.gen(function* () {
    const url = new URL(yield* socketUrl(yield* signInOwner));
    url.protocol = "http:";
    if (version === undefined) url.searchParams.delete(PROTOCOL_VERSION_QUERY_PARAM);
    else url.searchParams.set(PROTOCOL_VERSION_QUERY_PARAM, version);

    const response = yield* HttpClient.get(url);

    assert.strictEqual(response.status, 426);
    assert.deepInclude(yield* response.json, {
      code: "protocol_incompatible",
      protocolVersion: STARTER_PROTOCOL_VERSION,
    });
  }).pipe(Effect.provide(layer)),
);

it.live("only a client that manages access can watch access changes", () =>
  Effect.gen(function* () {
    const owner = yield* signInOwner;
    const device = yield* signInClient(owner, ["app:read", "app:write"]);
    const client = yield* connect(yield* socketUrl(device));

    const error = yield* client[WS_METHODS.subscribeAuthAccess]({}).pipe(
      Stream.runDrain,
      Effect.flip,
    );

    assert.deepStrictEqual(
      {
        tag: error._tag,
        scope: error._tag === "EnvironmentAuthorizationError" && error.requiredScope,
      },
      { tag: "EnvironmentAuthorizationError", scope: "auth:manage" },
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("a storage failure ends the call without sending SQLite detail to the client", () =>
  Effect.gen(function* () {
    const exit = yield* Effect.gen(function* () {
      const client = yield* connect(yield* socketUrl(yield* signInOwner));
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DROP TABLE notes`;
      return yield* Effect.exit(client[WS_METHODS.notesList]({}));
    }).pipe(Effect.scoped, Effect.provide(layerServer));
    // Read after shutdown, which writes the server's buffered log lines.
    const { serverLogPath } = yield* ServerConfig.ServerConfig;
    const serverLog = yield* FileSystem.FileSystem.use((fs) => fs.readFileString(serverLogPath));

    assert.isTrue(Exit.hasDies(exit));
    const sent = Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "";
    assert.include(sent, "The server could not complete this request.");
    assert.notInclude(sent, "SQLITE");
    assert.notInclude(sent, "no such table");
    assert.include(serverLog, "no such table: notes");
  }).pipe(Effect.provide(layerHost)),
);

const TraceRecordLine = Schema.Struct({
  name: Schema.String,
  spanId: Schema.String,
  parentSpanId: Schema.optional(Schema.String),
  attributes: Schema.Record(Schema.String, Schema.Unknown),
  links: Schema.Array(Schema.Struct({ spanId: Schema.String })),
  exit: Schema.Struct({ _tag: Schema.String }),
});
const decodeTraceRecordLine = Schema.decodeUnknownSync(Schema.fromJsonString(TraceRecordLine));

it.live("each RPC call writes a root span for its method and outcome, without credentials", () =>
  Effect.gen(function* () {
    const secrets = yield* Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const pairingUrl = yield* auth.issueStartupPairingUrl(yield* resolveListeningOrigin);
      const credential = new URLSearchParams(new URL(pairingUrl).hash.slice(1)).get("token") ?? "";
      const owner = yield* signIn(credential);
      const ownerUrl = yield* socketUrl(owner);
      const ownerClient = yield* connect(ownerUrl);
      yield* ownerClient[WS_METHODS.notesCreate]({ title: "Traced" });
      yield* ownerClient[WS_METHODS.notesSubscribe]({}).pipe(Stream.take(1), Stream.runDrain);

      const reader = yield* signInClient(owner, ["app:read"]);
      const readerClient = yield* connect(yield* socketUrl(reader));
      yield* Effect.flip(readerClient[WS_METHODS.notesCreate]({ title: "Denied" }));

      return [
        credential,
        owner.authorization.slice("Bearer ".length),
        new URL(ownerUrl).searchParams.get(WS_TICKET_QUERY_PARAM) ?? "",
      ];
    }).pipe(Effect.scoped, Effect.provide(layerServer));
    // Read after shutdown, which writes the buffered trace records.
    const { serverTracePath } = yield* ServerConfig.ServerConfig;
    const text = yield* FileSystem.FileSystem.use((fs) => fs.readFileString(serverTracePath));
    const records = text
      .trim()
      .split("\n")
      .map((line) => decodeTraceRecordLine(line));
    const rpc = records.filter((record) => record.name.startsWith("ws.rpc."));
    const sockets = records
      .filter((record) => record.name === "GET" && record.attributes["url.path"] === WS_PATH)
      .map((record) => record.spanId);

    assert.deepStrictEqual(
      rpc.map((record) => [record.name, record.exit._tag, record.attributes["rpc.aggregate"]]),
      [
        ["ws.rpc.notes.create", "Success", "notes"],
        ["ws.rpc.notes.subscribe", "Interrupted", "notes"],
        ["ws.rpc.notes.create", "Failure", "notes"],
      ],
    );
    for (const record of rpc) {
      assert.isUndefined(record.parentSpanId);
      assert.include(sockets, record.links[0]?.spanId);
      assert.strictEqual(record.attributes["rpc.method"], record.name.slice("ws.rpc.".length));
    }
    for (const secret of secrets) {
      assert.isNotEmpty(secret);
      assert.notInclude(text, secret);
    }
  }).pipe(Effect.provide(layerHost)),
);

it.effect("a session that expires closes its open socket", () =>
  Effect.gen(function* () {
    const sessions = yield* SessionStore.SessionStore;
    const issued = yield* sessions.issue({
      subject: "short-lived",
      role: "client",
      method: "bearer-session-token",
      scopes: ["app:read"],
      client: { deviceType: "unknown" },
      ttl: Duration.minutes(1),
    });
    const client = yield* connect(yield* socketUrl({ authorization: `Bearer ${issued.token}` }));
    yield* client[WS_METHODS.serverProbe]({});
    const subscription = yield* client[WS_METHODS.subscribeServerConfig]({}).pipe(
      Stream.runDrain,
      Effect.exit,
      Effect.forkScoped,
    );

    yield* TestClock.adjust("1 minute");
    const ended = yield* Fiber.join(subscription);

    assert.isTrue(Exit.isFailure(ended));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
