import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as AuthPairingLinks from "../persistence/AuthPairingLinks.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as DatabaseMigrationProgress from "../persistence/DatabaseMigrationProgress.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { layerAuth } from "../server.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";

const ORIGIN = "http://127.0.0.1:3773";

const layer = layerAuth.pipe(
  Layer.provideMerge(Layer.mergeAll(AuthSessions.layer, AuthPairingLinks.layer)),
  Layer.provideMerge(Sqlite.layerMemory),
  Layer.provideMerge(DatabaseMigrationProgress.layer),
  Layer.provideMerge(ServerConfig.layerTest()),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const request = (path: string, headers: Record<string, string> = {}) =>
  HttpServerRequest.fromWeb(new Request(new URL(path, ORIGIN), { headers }));

const bearer = (token: string) =>
  request("/api/auth/session", { authorization: `Bearer ${token}` });

const credentialOf = (pairingUrl: string) =>
  new URLSearchParams(new URL(pairingUrl).hash.slice(1)).get("token") ?? "";

const signIn = (credential: string) =>
  EnvironmentAuth.EnvironmentAuth.use((auth) =>
    auth.exchangeBootstrapCredential({
      credential,
      sessionMethod: "bearer-session-token",
      request: request("/api/auth/bootstrap"),
    }),
  );

it.layer(layer)("EnvironmentAuth", (it) => {
  it.effect("a startup pairing link signs in the owner once", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const credential = credentialOf(yield* auth.issueStartupPairingUrl(ORIGIN));

      const session = yield* signIn(credential);
      const verified = yield* auth.authenticateRequest(bearer(session.token));
      const replay = yield* Effect.flip(signIn(credential));

      assert.strictEqual(session.role, "owner");
      assert.deepStrictEqual(session.scopes, ["app:read", "app:write", "auth:manage"]);
      assert.strictEqual(verified.sessionId, session.sessionId);
      assert.strictEqual(replay._tag, "EnvironmentAuthCredentialError");
    }),
  );

  it.effect("a pairing link cannot grant a scope its creator lacks", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;

      const error = yield* Effect.flip(
        auth.createPairingLink({ creatorScopes: ["app:read"], scopes: ["app:read", "app:write"] }),
      );

      assert.deepStrictEqual(
        {
          tag: error._tag,
          scope: error._tag === "EnvironmentAuthScopeError" && error.requiredScope,
        },
        { tag: "EnvironmentAuthScopeError", scope: "app:write" },
      );
    }),
  );

  it.effect("a pairing link grants a client session limited to its scopes", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const link = yield* auth.createPairingLink({
        creatorScopes: ["app:read", "app:write", "auth:manage"],
        scopes: ["app:read"],
      });

      const session = yield* signIn(link.credential);

      assert.strictEqual(session.role, "client");
      assert.deepStrictEqual(session.scopes, ["app:read"]);
    }),
  );

  it.effect("a pairing link stops working once its five minutes pass", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const link = yield* auth.createPairingLink({ creatorScopes: ["app:read", "app:write"] });

      yield* TestClock.adjust("5 minutes");
      const error = yield* Effect.flip(signIn(link.credential));

      assert.strictEqual(error._tag, "EnvironmentAuthCredentialError");
    }),
  );

  it.effect("revoking a session rejects its credential", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const session = yield* signIn(credentialOf(yield* auth.issueStartupPairingUrl(ORIGIN)));

      assert.isTrue(yield* auth.revokeSession(session.sessionId));
      const error = yield* Effect.flip(auth.authenticateRequest(bearer(session.token)));

      assert.deepStrictEqual(
        {
          tag: error._tag,
          reason: error._tag === "EnvironmentAuthCredentialError" && error.reason,
        },
        { tag: "EnvironmentAuthCredentialError", reason: "invalid_credential" },
      );
    }),
  );

  it.effect("an expired session cannot be revoked", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const session = yield* signIn(credentialOf(yield* auth.issueStartupPairingUrl(ORIGIN)));

      yield* TestClock.adjust("30 days");

      assert.isFalse(yield* auth.revokeSession(session.sessionId));
    }),
  );

  it.effect("a session cookie is refused from a foreign origin", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const session = yield* signIn(credentialOf(yield* auth.issueStartupPairingUrl(ORIGIN)));
      const cookie = `${auth.descriptor.sessionCookieName}=${session.token}`;

      const sameOrigin = yield* auth.authenticateRequest(
        request("/api/auth/session", { cookie, origin: ORIGIN, host: "127.0.0.1:3773" }),
      );
      const foreign = yield* Effect.flip(
        auth.authenticateRequest(
          request("/api/auth/session", {
            cookie,
            origin: "https://attacker.example",
            host: "127.0.0.1:3773",
          }),
        ),
      );

      assert.strictEqual(sameOrigin.sessionId, session.sessionId);
      assert.strictEqual(foreign._tag, "EnvironmentAuthCredentialError");
    }),
  );

  it.effect("a WebSocket ticket authenticates an upgrade until it expires", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const session = yield* signIn(credentialOf(yield* auth.issueStartupPairingUrl(ORIGIN)));
      const { ticket } = yield* auth.issueWebSocketTicket(session.sessionId);
      const upgrade = request(`/ws?wsTicket=${encodeURIComponent(ticket)}`);

      const verified = yield* auth.authenticateWebSocketUpgrade(upgrade);
      yield* TestClock.adjust("5 minutes");
      const expired = yield* Effect.flip(auth.authenticateWebSocketUpgrade(upgrade));

      assert.strictEqual(verified.sessionId, session.sessionId);
      assert.strictEqual(expired._tag, "EnvironmentAuthCredentialError");
    }),
  );
});
