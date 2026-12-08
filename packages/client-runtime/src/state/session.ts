import type {
  AuthBootstrapInput,
  AuthCreatePairingLinkInput,
  AuthSessionId,
} from "@starter/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { PrimaryEnvironmentAuth } from "../platform/capabilities.ts";
import {
  bearerHeaders,
  DEFAULT_ENVIRONMENT_HTTP_TIMEOUT_MS,
  environmentEndpointUrl,
  executeEnvironmentHttpRequest,
  makeEnvironmentHttpClient,
} from "../rpc/http.ts";

// The browser authenticates these requests with the session cookie.
const withCookies = Effect.provideService(FetchHttpClient.RequestInit, {
  cache: "no-store",
  credentials: "include",
});

const currentBearerHeaders = PrimaryEnvironmentAuth.pipe(
  Effect.flatMap((auth) => auth.bearerToken),
  Effect.map((token) => bearerHeaders(Option.getOrNull(token))),
);

/** Whether this client is signed in, and how the server lets clients sign in. */
export const fetchAuthSessionState = Effect.fn("AuthSession.fetchState")(function* (
  httpBaseUrl: string,
) {
  const client = yield* makeEnvironmentHttpClient(httpBaseUrl);
  const headers = yield* currentBearerHeaders;
  return yield* executeEnvironmentHttpRequest(
    environmentEndpointUrl(httpBaseUrl, "/api/auth/session"),
    DEFAULT_ENVIRONMENT_HTTP_TIMEOUT_MS,
    client.auth.session({ headers }),
  );
}, withCookies);

/** Exchanges a one-time credential for a session cookie, or a bearer token when asked. */
export const bootstrapAuthSession = Effect.fn("AuthSession.bootstrap")(function* (
  httpBaseUrl: string,
  input: AuthBootstrapInput,
) {
  const client = yield* makeEnvironmentHttpClient(httpBaseUrl);
  return yield* executeEnvironmentHttpRequest(
    environmentEndpointUrl(httpBaseUrl, "/api/auth/bootstrap"),
    DEFAULT_ENVIRONMENT_HTTP_TIMEOUT_MS,
    client.auth.bootstrap({ payload: input }),
  );
}, withCookies);

export const logoutAuthSession = Effect.fn("AuthSession.logout")(function* (httpBaseUrl: string) {
  const client = yield* makeEnvironmentHttpClient(httpBaseUrl);
  const headers = yield* currentBearerHeaders;
  return yield* executeEnvironmentHttpRequest(
    environmentEndpointUrl(httpBaseUrl, "/api/auth/logout"),
    DEFAULT_ENVIRONMENT_HTTP_TIMEOUT_MS,
    client.auth.logout({ headers }),
  );
}, withCookies);

/** Needs the `auth:manage` scope. */
export const createPairingLink = Effect.fn("AuthSession.createPairingLink")(function* (
  httpBaseUrl: string,
  input: AuthCreatePairingLinkInput,
) {
  const client = yield* makeEnvironmentHttpClient(httpBaseUrl);
  const headers = yield* currentBearerHeaders;
  return yield* executeEnvironmentHttpRequest(
    environmentEndpointUrl(httpBaseUrl, "/api/auth/pairing-links"),
    DEFAULT_ENVIRONMENT_HTTP_TIMEOUT_MS,
    client.auth.createPairingLink({ headers, payload: input }),
  );
}, withCookies);

/** Needs the `auth:manage` scope. */
export const revokeAuthSession = Effect.fn("AuthSession.revokeSession")(function* (
  httpBaseUrl: string,
  sessionId: AuthSessionId,
) {
  const client = yield* makeEnvironmentHttpClient(httpBaseUrl);
  const headers = yield* currentBearerHeaders;
  return yield* executeEnvironmentHttpRequest(
    environmentEndpointUrl(httpBaseUrl, "/api/auth/sessions/revoke"),
    DEFAULT_ENVIRONMENT_HTTP_TIMEOUT_MS,
    client.auth.revokeSession({ headers, payload: { sessionId } }),
  );
}, withCookies);
