import {
  AUTH_HTTP_PATHS,
  type AuthBootstrapInput,
  type AuthCreatePairingLinkInput,
  type AuthSessionId,
} from "@starter/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { PrimaryEnvironmentAuth } from "../platform/capabilities.ts";
import {
  authRequestInit,
  bearerHeaders,
  DEFAULT_ENVIRONMENT_HTTP_TIMEOUT_MS,
  environmentEndpointUrl,
  executeEnvironmentHttpRequest,
  makeEnvironmentHttpClient,
} from "../rpc/http.ts";

const currentBearerToken = PrimaryEnvironmentAuth.pipe(
  Effect.flatMap((auth) => auth.bearerToken),
  Effect.map(Option.getOrNull),
);

/** Whether this client is signed in, and how the server lets clients sign in. */
export const fetchAuthSessionState = Effect.fn("AuthSession.fetchState")(function* (
  httpBaseUrl: string,
) {
  const client = yield* makeEnvironmentHttpClient(httpBaseUrl);
  const token = yield* currentBearerToken;
  return yield* executeEnvironmentHttpRequest(
    environmentEndpointUrl(httpBaseUrl, AUTH_HTTP_PATHS.session),
    DEFAULT_ENVIRONMENT_HTTP_TIMEOUT_MS,
    client.auth.session({ headers: bearerHeaders(token) }),
  ).pipe(Effect.provideService(FetchHttpClient.RequestInit, authRequestInit(token)));
});

/** Exchanges a one-time credential for a session cookie, or a bearer token when asked. */
export const bootstrapAuthSession = Effect.fn("AuthSession.bootstrap")(
  function* (httpBaseUrl: string, input: AuthBootstrapInput) {
    const client = yield* makeEnvironmentHttpClient(httpBaseUrl);
    return yield* executeEnvironmentHttpRequest(
      environmentEndpointUrl(httpBaseUrl, AUTH_HTTP_PATHS.bootstrap),
      DEFAULT_ENVIRONMENT_HTTP_TIMEOUT_MS,
      client.auth.bootstrap({ payload: input }),
    );
  },
  Effect.provideService(FetchHttpClient.RequestInit, {
    cache: "no-store",
    credentials: "include",
  }),
);

export const logoutAuthSession = Effect.fn("AuthSession.logout")(function* (httpBaseUrl: string) {
  const client = yield* makeEnvironmentHttpClient(httpBaseUrl);
  const token = yield* currentBearerToken;
  return yield* executeEnvironmentHttpRequest(
    environmentEndpointUrl(httpBaseUrl, AUTH_HTTP_PATHS.logout),
    DEFAULT_ENVIRONMENT_HTTP_TIMEOUT_MS,
    client.auth.logout({ headers: bearerHeaders(token) }),
  ).pipe(Effect.provideService(FetchHttpClient.RequestInit, authRequestInit(token)));
});

/** Needs the `auth:manage` scope. */
export const createPairingLink = Effect.fn("AuthSession.createPairingLink")(function* (
  httpBaseUrl: string,
  input: AuthCreatePairingLinkInput,
) {
  const client = yield* makeEnvironmentHttpClient(httpBaseUrl);
  const token = yield* currentBearerToken;
  return yield* executeEnvironmentHttpRequest(
    environmentEndpointUrl(httpBaseUrl, AUTH_HTTP_PATHS.pairingLinks),
    DEFAULT_ENVIRONMENT_HTTP_TIMEOUT_MS,
    client.auth.createPairingLink({ headers: bearerHeaders(token), payload: input }),
  ).pipe(Effect.provideService(FetchHttpClient.RequestInit, authRequestInit(token)));
});

/** Needs the `auth:manage` scope. */
export const revokeAuthSession = Effect.fn("AuthSession.revokeSession")(function* (
  httpBaseUrl: string,
  sessionId: AuthSessionId,
) {
  const client = yield* makeEnvironmentHttpClient(httpBaseUrl);
  const token = yield* currentBearerToken;
  return yield* executeEnvironmentHttpRequest(
    environmentEndpointUrl(httpBaseUrl, AUTH_HTTP_PATHS.revokeSession),
    DEFAULT_ENVIRONMENT_HTTP_TIMEOUT_MS,
    client.auth.revokeSession({ headers: bearerHeaders(token), payload: { sessionId } }),
  ).pipe(Effect.provideService(FetchHttpClient.RequestInit, authRequestInit(token)));
});

/** Revokes an unspent pairing link. Needs the `auth:manage` scope. */
export const revokePairingLink = Effect.fn("AuthSession.revokePairingLink")(function* (
  httpBaseUrl: string,
  id: string,
) {
  const client = yield* makeEnvironmentHttpClient(httpBaseUrl);
  const token = yield* currentBearerToken;
  return yield* executeEnvironmentHttpRequest(
    environmentEndpointUrl(httpBaseUrl, AUTH_HTTP_PATHS.revokePairingLink),
    DEFAULT_ENVIRONMENT_HTTP_TIMEOUT_MS,
    client.auth.revokePairingLink({ headers: bearerHeaders(token), payload: { id } }),
  ).pipe(Effect.provideService(FetchHttpClient.RequestInit, authRequestInit(token)));
});
