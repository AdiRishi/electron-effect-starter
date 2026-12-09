import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ALL_AUTH_SCOPES,
  type AuthAccessStreamEvent,
  AuthSessionId,
  type AuthSessionMethod,
} from "@starter/contracts";
import { currentDesktopBootstrapToken } from "@starter/shared/desktopBootstrapToken";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as AuthPairingLinks from "../persistence/AuthPairingLinks.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as DatabaseMigrationProgress from "../persistence/DatabaseMigrationProgress.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { layerAuth } from "../server.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as PairingGrantStore from "./PairingGrantStore.ts";
import * as SessionStore from "./SessionStore.ts";

const ORIGIN = "http://127.0.0.1:3773";
const DESKTOP_SECRET = "desktop-secret";

const makeLayer = (overrides?: Partial<ServerConfig.ServerConfigShape>) =>
  layerAuth.pipe(
    Layer.provideMerge(Layer.mergeAll(AuthSessions.layer, AuthPairingLinks.layer)),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provideMerge(DatabaseMigrationProgress.layer),
    Layer.provideMerge(ServerConfig.layerTest(overrides)),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const request = (path: string, headers: Record<string, string> = {}) =>
  HttpServerRequest.fromWeb(new Request(new URL(path, ORIGIN), { headers }));

const bearer = (token: string) =>
  request("/api/auth/session", { authorization: `Bearer ${token}` });

const credentialOf = (pairingUrl: string) =>
  new URLSearchParams(new URL(pairingUrl).hash.slice(1)).get("token") ?? "";

const signIn = (
  credential: string,
  options: { readonly sessionMethod?: AuthSessionMethod; readonly clientLabel?: string } = {},
) =>
  EnvironmentAuth.EnvironmentAuth.use((auth) =>
    auth.exchangeBootstrapCredential({
      credential,
      sessionMethod: options.sessionMethod ?? "bearer-session-token",
      request: request("/api/auth/bootstrap"),
      ...(options.clientLabel === undefined ? {} : { clientLabel: options.clientLabel }),
    }),
  );

const desktopCredential = Effect.gen(function* () {
  const now = yield* DateTime.now;
  return yield* currentDesktopBootstrapToken(DESKTOP_SECRET, now.epochMilliseconds);
});

const activeSessionIds = SessionStore.SessionStore.use((sessions) =>
  sessions.listActive(undefined),
).pipe(Effect.map((active) => active.map((entry) => entry.sessionId)));

it.effect("rotates desktop bearer sessions without accumulating authorized clients", () =>
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;
    const browser = yield* signIn(yield* desktopCredential, {
      sessionMethod: "browser-session-cookie",
    });
    const staleSessions = yield* Effect.forEach([1, 2, 3], () =>
      sessions.issue({
        subject: "desktop-bootstrap",
        role: "owner",
        method: "bearer-session-token",
        scopes: ALL_AUTH_SCOPES,
        client: { deviceType: "desktop" },
      }),
    );
    const link = yield* auth.createPairingLink({ creatorScopes: ALL_AUTH_SCOPES });
    const paired = yield* signIn(link.credential, { clientLabel: "Electron Effect Starter" });
    const first = yield* signIn(yield* desktopCredential);
    const firstSession = yield* auth.authenticateRequest(bearer(first.token));
    const second = yield* signIn(yield* desktopCredential);

    const active = yield* activeSessionIds;
    const firstError = yield* Effect.flip(auth.authenticateRequest(bearer(first.token)));
    const secondSession = yield* auth.authenticateRequest(bearer(second.token));

    assert.lengthOf(active, 3);
    assert.include(active, browser.sessionId);
    assert.include(active, secondSession.sessionId);
    assert.notInclude(active, firstSession.sessionId);
    assert.strictEqual(firstError._tag, "EnvironmentAuthCredentialError");
    for (const stale of staleSessions) {
      const error = yield* Effect.flip(sessions.verify(stale.token));
      assert.strictEqual(error._tag === "SessionCredentialInvalidError" && error.reason, "revoked");
    }
    const pairedSession = yield* auth.authenticateRequest(bearer(paired.token));
    assert.strictEqual(pairedSession.subject, "pairing-link");
    assert.include(active, pairedSession.sessionId);
  }).pipe(Effect.provide(makeLayer({ desktopBootstrapSecret: DESKTOP_SECRET }))),
);

it.layer(makeLayer())("EnvironmentAuth", (it) => {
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

  it.effect("a pairing link that grants auth:manage signs in an owner", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const link = yield* auth.createPairingLink({
        creatorScopes: ALL_AUTH_SCOPES,
        scopes: ["app:read", "auth:manage"],
      });

      const session = yield* signIn(link.credential);

      assert.strictEqual(session.role, "owner");
      assert.deepStrictEqual(session.scopes, ["app:read", "auth:manage"]);
    }),
  );

  it.effect("a session takes the client's label unless its pairing link has one", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const unlabelled = yield* auth.createPairingLink({ creatorScopes: ALL_AUTH_SCOPES });
      const labelled = yield* auth.createPairingLink({
        creatorScopes: ALL_AUTH_SCOPES,
        label: "Kitchen iPad",
      });

      const fromClient = yield* signIn(unlabelled.credential, { clientLabel: "Phone" });
      const fromLink = yield* signIn(labelled.credential, { clientLabel: "Phone" });

      const labelOf = (sessionId: AuthSessionId) =>
        sessions
          .listActive(undefined)
          .pipe(
            Effect.map(
              (active) => active.find((entry) => entry.sessionId === sessionId)?.client.label,
            ),
          );
      assert.deepStrictEqual(
        [yield* labelOf(fromClient.sessionId), yield* labelOf(fromLink.sessionId)],
        ["Phone", "Kitchen iPad"],
      );
    }),
  );

  it.effect("creates, lists, and revokes client pairing links", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const grants = yield* PairingGrantStore.PairingGrantStore;

      const created = yield* auth.createPairingLink({
        creatorScopes: ALL_AUTH_SCOPES,
        scopes: ["app:read"],
        label: "CI phone",
      });
      const listedBeforeRevoke = yield* grants.listActive;
      const revoked = yield* auth.revokePairingLink(created.id);
      const listedAfterRevoke = yield* grants.listActive;
      const signInError = yield* Effect.flip(signIn(created.credential));

      assert.deepStrictEqual(created.scopes, ["app:read"]);
      const listed = listedBeforeRevoke.find((link) => link.id === created.id);
      assert.strictEqual(listed?.label, "CI phone");
      assert.notProperty(listed, "credential");
      assert.isTrue(revoked);
      assert.isUndefined(listedAfterRevoke.find((link) => link.id === created.id));
      assert.strictEqual(signInError._tag, "EnvironmentAuthCredentialError");
    }),
  );

  it.effect("a spent or already revoked pairing link cannot be revoked", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const spent = yield* auth.createPairingLink({ creatorScopes: ALL_AUTH_SCOPES });
      const revoked = yield* auth.createPairingLink({ creatorScopes: ALL_AUTH_SCOPES });
      yield* signIn(spent.credential);
      yield* auth.revokePairingLink(revoked.id);

      assert.deepStrictEqual(
        [
          yield* auth.revokePairingLink(spent.id),
          yield* auth.revokePairingLink(revoked.id),
          yield* auth.revokePairingLink("no-such-link"),
        ],
        [false, false, false],
      );
    }),
  );

  it.effect("the access stream drops a pairing link once it is revoked", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const link = yield* auth.createPairingLink({ creatorScopes: ALL_AUTH_SCOPES });
      const events = yield* Queue.unbounded<AuthAccessStreamEvent>();
      yield* auth.streamAccess(AuthSessionId.make("observer")).pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const snapshot = yield* Queue.take(events);

      yield* auth.revokePairingLink(link.id);
      const removal = yield* Queue.take(events);

      assert.isTrue(
        snapshot.type === "snapshot" &&
          snapshot.payload.pairingLinks.some((entry) => entry.id === link.id),
      );
      assert.deepStrictEqual(
        { type: removal.type, payload: removal.payload },
        { type: "pairingLinkRemoved", payload: { id: link.id } },
      );
    }).pipe(Effect.scoped),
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
