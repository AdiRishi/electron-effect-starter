import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AUTH_HTTP_PATHS,
  AuthBootstrapResult,
  AuthPairingLinkResult,
  AuthPairingLinkRevokeResult,
  AuthSessionStatus,
  EnvironmentRequestInvalidError,
  EnvironmentScopeRequiredError,
} from "@starter/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import * as ServerConfig from "../config.ts";
import { layerServer } from "../server.ts";
import { resolveListeningOrigin } from "../startupAccess.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";

const layer = layerServer.pipe(
  Layer.provideMerge(ServerConfig.layerTest()),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
);

const send = Effect.fn("test.send")(function* (
  method: "GET" | "POST",
  path: string,
  options: { readonly headers?: Record<string, string>; readonly body?: unknown } = {},
) {
  const client = yield* HttpClient.HttpClient;
  const url = new URL(path, yield* resolveListeningOrigin).toString();
  const request = HttpClientRequest.make(method)(url, {
    headers: options.headers ?? {},
  });
  return yield* client.execute(
    options.body === undefined ? request : HttpClientRequest.bodyJsonUnsafe(request, options.body),
  );
});

const startupCredential = Effect.gen(function* () {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const pairingUrl = yield* auth.issueStartupPairingUrl(yield* resolveListeningOrigin);
  return new URLSearchParams(new URL(pairingUrl).hash.slice(1)).get("token") ?? "";
});

const sessionCookie = (response: HttpClientResponse.HttpClientResponse) => {
  const header = response.headers["set-cookie"] ?? "";
  return { header, pair: header.split(";")[0] ?? "" };
};

const signInWithCookie = Effect.fn("test.signInWithCookie")(function* (
  credential: string,
  headers: Record<string, string> = {},
) {
  return yield* send("POST", AUTH_HTTP_PATHS.bootstrap, {
    headers,
    body: { credential, sessionMethod: "browser-session-cookie" },
  });
});

const signInWithBearer = Effect.fn("test.signInWithBearer")(function* (credential: string) {
  const response = yield* send("POST", AUTH_HTTP_PATHS.bootstrap, {
    body: { credential, sessionMethod: "bearer-session-token" },
  });
  const result = yield* HttpIncomingMessage.schemaBodyJson(AuthBootstrapResult)(response);
  assert.strictEqual(result.sessionMethod, "bearer-session-token");
  const token = result.sessionMethod === "bearer-session-token" ? result.sessionToken : undefined;
  return {
    sessionId: result.sessionId,
    authorization: `Bearer ${token === undefined ? "" : Redacted.value(token)}`,
  };
});

const createPairingLink = Effect.fn("test.createPairingLink")(function* (
  authorization: string,
  scopes: ReadonlyArray<string>,
) {
  return yield* send("POST", AUTH_HTTP_PATHS.pairingLinks, {
    headers: { authorization },
    body: { scopes },
  });
});

const linkCredential = Effect.fn("test.linkCredential")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  const link = yield* HttpIncomingMessage.schemaBodyJson(AuthPairingLinkResult)(response);
  return Redacted.value(link.credential);
});

const isAuthenticated = Effect.fn("test.isAuthenticated")(function* (
  headers: Record<string, string>,
) {
  const response = yield* send("GET", AUTH_HTTP_PATHS.session, { headers });
  return (yield* HttpIncomingMessage.schemaBodyJson(AuthSessionStatus)(response)).authenticated;
});

it.live("a browser sign-in sets an HttpOnly, SameSite=Lax cookie that is never cached", () =>
  Effect.gen(function* () {
    const response = yield* signInWithCookie(yield* startupCredential);
    const { header } = sessionCookie(response);

    assert.strictEqual(response.status, 200);
    assert.match(header, /HttpOnly/i);
    assert.match(header, /SameSite=Lax/i);
    assert.notMatch(header, /Secure/i);
    assert.strictEqual(response.headers["cache-control"], "no-store");
    assert.strictEqual(response.headers["pragma"], "no-cache");
  }).pipe(Effect.provide(layer)),
);

it.live("a sign-in through a TLS proxy marks the cookie Secure", () =>
  Effect.gen(function* () {
    const response = yield* signInWithCookie(yield* startupCredential, {
      "x-forwarded-proto": "https",
    });

    assert.match(sessionCookie(response).header, /Secure/i);
  }).pipe(Effect.provide(layer)),
);

it.live("credential responses for tickets and pairing links are never cached", () =>
  Effect.gen(function* () {
    const owner = yield* signInWithBearer(yield* startupCredential);

    const ticket = yield* send("POST", AUTH_HTTP_PATHS.wsTicket, {
      headers: { authorization: owner.authorization },
    });
    const link = yield* createPairingLink(owner.authorization, ["app:read"]);

    assert.deepStrictEqual(
      [ticket, link].map((response) => [response.status, response.headers["cache-control"]]),
      [
        [200, "no-store"],
        [200, "no-store"],
      ],
    );
  }).pipe(Effect.provide(layer)),
);

it.live("a session cookie counts only from this server's own origin", () =>
  Effect.gen(function* () {
    const origin = yield* resolveListeningOrigin;
    const { pair: cookie } = sessionCookie(yield* signInWithCookie(yield* startupCredential));

    const results = {
      noOrigin: yield* isAuthenticated({ cookie }),
      sameOrigin: yield* isAuthenticated({ cookie, origin }),
      sameSiteFetch: yield* isAuthenticated({
        cookie,
        origin: "https://attacker.example",
        "sec-fetch-site": "same-origin",
      }),
      opaqueOrigin: yield* isAuthenticated({ cookie, origin: "null" }),
      foreignOrigin: yield* isAuthenticated({ cookie, origin: "https://attacker.example" }),
    };

    assert.deepStrictEqual(results, {
      noOrigin: true,
      sameOrigin: true,
      sameSiteFetch: true,
      opaqueOrigin: false,
      foreignOrigin: false,
    });
  }).pipe(Effect.provide(layer)),
);

it.live("pairing again from a signed-in browser ends the browser's previous session", () =>
  Effect.gen(function* () {
    const owner = yield* signInWithBearer(yield* startupCredential);
    const first = sessionCookie(
      yield* signInWithCookie(
        yield* linkCredential(yield* createPairingLink(owner.authorization, ["app:read"])),
      ),
    );

    const second = sessionCookie(
      yield* signInWithCookie(
        yield* linkCredential(yield* createPairingLink(owner.authorization, ["app:read"])),
        { cookie: first.pair },
      ),
    );

    assert.deepStrictEqual(
      [
        yield* isAuthenticated({ cookie: first.pair }),
        yield* isAuthenticated({ cookie: second.pair }),
      ],
      [false, true],
    );
  }).pipe(Effect.provide(layer)),
);

it.live("an owner cannot revoke their own session, nor one that is not live", () =>
  Effect.gen(function* () {
    const owner = yield* signInWithBearer(yield* startupCredential);

    const self = yield* send("POST", AUTH_HTTP_PATHS.revokeSession, {
      headers: { authorization: owner.authorization },
      body: { sessionId: owner.sessionId },
    });
    const unknown = yield* send("POST", AUTH_HTTP_PATHS.revokeSession, {
      headers: { authorization: owner.authorization },
      body: { sessionId: "no-such-session" },
    });

    assert.deepStrictEqual([self.status, unknown.status], [400, 404]);
  }).pipe(Effect.provide(layer)),
);

it.live("a pairing link cannot grant a scope its creator lacks", () =>
  Effect.gen(function* () {
    const owner = yield* signInWithBearer(yield* startupCredential);
    const manager = yield* signInWithBearer(
      yield* linkCredential(
        yield* createPairingLink(owner.authorization, ["app:read", "auth:manage"]),
      ),
    );

    const escalation = yield* createPairingLink(manager.authorization, ["app:write"]);

    assert.strictEqual(escalation.status, 403);
    const error = yield* HttpIncomingMessage.schemaBodyJson(EnvironmentScopeRequiredError)(
      escalation,
    );
    assert.strictEqual(error.requiredScope, "app:write");
  }).pipe(Effect.provide(layer)),
);

it.live("a pairing link request with no scopes or a repeated scope is rejected", () =>
  Effect.gen(function* () {
    const owner = yield* signInWithBearer(yield* startupCredential);

    const responses = [
      yield* createPairingLink(owner.authorization, []),
      yield* createPairingLink(owner.authorization, ["app:read", "app:read"]),
    ];

    for (const response of responses) {
      assert.strictEqual(response.status, 400);
      const error = yield* HttpIncomingMessage.schemaBodyJson(EnvironmentRequestInvalidError)(
        response,
      );
      assert.strictEqual(error.reason, "invalid_scope");
    }
  }).pipe(Effect.provide(layer)),
);

it.live("revoking a pairing link needs auth:manage and reports whether it revoked one", () =>
  Effect.gen(function* () {
    const owner = yield* signInWithBearer(yield* startupCredential);
    const reader = yield* signInWithBearer(
      yield* linkCredential(yield* createPairingLink(owner.authorization, ["app:read"])),
    );
    const link = yield* HttpIncomingMessage.schemaBodyJson(AuthPairingLinkResult)(
      yield* createPairingLink(owner.authorization, ["app:read"]),
    );
    const revoke = (authorization: string) =>
      send("POST", AUTH_HTTP_PATHS.revokePairingLink, {
        headers: { authorization },
        body: { id: link.id },
      });

    const refused = yield* revoke(reader.authorization);
    const first = yield* revoke(owner.authorization);
    const second = yield* revoke(owner.authorization);

    assert.strictEqual(refused.status, 403);
    assert.deepStrictEqual(
      [
        yield* HttpIncomingMessage.schemaBodyJson(AuthPairingLinkRevokeResult)(first),
        yield* HttpIncomingMessage.schemaBodyJson(AuthPairingLinkRevokeResult)(second),
      ],
      [{ revoked: true }, { revoked: false }],
    );
  }).pipe(Effect.provide(layer)),
);
