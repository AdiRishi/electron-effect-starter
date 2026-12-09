import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { type AuthScopes, type AuthSessionMethod } from "@starter/contracts";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as DatabaseMigrationProgress from "../persistence/DatabaseMigrationProgress.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as PayloadSigner from "./PayloadSigner.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as SessionStore from "./SessionStore.ts";

const layer = SessionStore.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(AuthSessions.layer, ServerSecretStore.layer)),
  Layer.provideMerge(Sqlite.layerMemory),
  Layer.provideMerge(DatabaseMigrationProgress.layer),
  Layer.provideMerge(ServerConfig.layerTest()),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const issue = (input: {
  readonly subject: string;
  readonly method?: AuthSessionMethod;
  readonly scopes?: AuthScopes;
  readonly ttl?: Duration.Duration;
  readonly replaceActiveForSubjectAndMethod?: boolean;
}) =>
  SessionStore.SessionStore.use((sessions) =>
    sessions.issue({
      role: "owner",
      method: "bearer-session-token",
      scopes: ["app:read"],
      client: { deviceType: "desktop" },
      ...input,
    }),
  );

const activeSessions = SessionStore.SessionStore.use((sessions) => sessions.listActive(undefined));

it.effect.each(["revoke", "replace"] as const)(
  "%s ends every connection for that session and leaves other sessions connected",
  (operation) =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const owner = yield* issue({ subject: "owner" });
      const client = yield* issue({ subject: "desktop-bootstrap" });
      const ownerInvalidated = yield* Deferred.make<void>();
      yield* sessions
        .awaitInvalidation(owner.sessionId)
        .pipe(
          Effect.andThen(Deferred.succeed(ownerInvalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      const first = yield* sessions
        .awaitInvalidation(client.sessionId)
        .pipe(Effect.forkScoped({ startImmediately: true }));
      const second = yield* sessions
        .awaitInvalidation(client.sessionId)
        .pipe(Effect.forkScoped({ startImmediately: true }));

      if (operation === "revoke") yield* sessions.revoke(client.sessionId);
      else yield* issue({ subject: "desktop-bootstrap", replaceActiveForSubjectAndMethod: true });
      yield* Fiber.join(first);
      yield* Fiber.join(second);

      assert.isFalse(yield* Deferred.isDone(ownerInvalidated));
      yield* sessions.awaitInvalidation(client.sessionId);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("takes scopes from the session record", () =>
  Effect.gen(function* () {
    const sessions = yield* SessionStore.SessionStore;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const scopes = ["app:read"] as const;
    const issued = yield* issue({ subject: "pairing-link", scopes });
    const [encodedPayload = ""] = issued.token.split(".");
    const decoded = Base64Url.decodeString(encodedPayload);
    const currentClaims = Result.isSuccess(decoded) ? decoded.success : "";
    assert.include(currentClaims, '"scopes":["app:read"]');
    const signer = yield* PayloadSigner.fromSecret(
      yield* secrets.getOrCreateRandom("server-signing-key", 32),
    );
    const payload = Base64Url.encode(
      new TextEncoder().encode(
        currentClaims.replace(/"scopes":\[[^\]]*\]/, '"scopes":["auth:manage"]'),
      ),
    );
    const editedToken = `${payload}.${yield* signer.sign(payload)}`;

    assert.deepStrictEqual((yield* sessions.verify(issued.token)).scopes, scopes);
    assert.deepStrictEqual((yield* sessions.verify(editedToken)).scopes, scopes);
  }).pipe(Effect.provide(layer)),
);

it.effect("atomically replaces active sessions with the same subject and method", () =>
  Effect.gen(function* () {
    const sessions = yield* SessionStore.SessionStore;
    const browser = yield* issue({
      subject: "desktop-bootstrap",
      method: "browser-session-cookie",
    });
    const [firstBearer, secondBearer] = yield* Effect.all(
      [
        issue({ subject: "desktop-bootstrap", replaceActiveForSubjectAndMethod: true }),
        issue({ subject: "desktop-bootstrap", replaceActiveForSubjectAndMethod: true }),
      ],
      { concurrency: "unbounded" },
    );

    const active = yield* activeSessions;
    const bearerVerification = yield* Effect.all([
      sessions.verify(firstBearer.token).pipe(Effect.option),
      sessions.verify(secondBearer.token).pipe(Effect.option),
    ]);

    assert.lengthOf(active, 2);
    assert.isDefined(active.find((entry) => entry.sessionId === browser.sessionId));
    assert.lengthOf(
      active.filter(
        (entry) => entry.subject === "desktop-bootstrap" && entry.method === "bearer-session-token",
      ),
      1,
    );
    assert.lengthOf(bearerVerification.filter(Option.isSome), 1);
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps the previous desktop session valid when replacement fails", () =>
  Effect.gen(function* () {
    const sessions = yield* SessionStore.SessionStore;
    const sql = yield* SqlClient.SqlClient;
    const previous = yield* issue({ subject: "desktop-bootstrap" });
    yield* sql`
      CREATE TRIGGER reject_auth_session_insert BEFORE INSERT ON auth_sessions
      BEGIN
        SELECT RAISE(ABORT, 'simulated insert failure');
      END
    `;

    const error = yield* issue({
      subject: "desktop-bootstrap",
      replaceActiveForSubjectAndMethod: true,
    }).pipe(Effect.flip);

    assert.strictEqual(error._tag, "SessionStoreError");
    assert.strictEqual((yield* sessions.verify(previous.token)).sessionId, previous.sessionId);
    assert.deepStrictEqual(
      (yield* activeSessions).map((session) => session.sessionId),
      [previous.sessionId],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("rejects WebSocket tickets once the parent session has expired", () =>
  Effect.gen(function* () {
    const sessions = yield* SessionStore.SessionStore;
    const issued = yield* issue({ subject: "short-lived", ttl: Duration.seconds(1) });
    const { ticket } = yield* sessions.issueWebSocketTicket(issued.sessionId, "rpc");

    yield* TestClock.adjust(Duration.seconds(2));

    const error = yield* Effect.flip(sessions.verifyWebSocketTicket(ticket, "rpc"));
    assert.deepStrictEqual(
      {
        tag: error._tag,
        reason: error._tag === "SessionCredentialInvalidError" && error.reason,
        sessionId: error._tag === "SessionCredentialInvalidError" && error.sessionId,
      },
      { tag: "SessionCredentialInvalidError", reason: "expired", sessionId: issued.sessionId },
    );
  }).pipe(Effect.provide(layer)),
);
