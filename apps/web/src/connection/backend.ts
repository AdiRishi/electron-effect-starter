import { ConnectionTransientError } from "@starter/client-runtime/connection";
import { PrimaryEnvironmentAuth } from "@starter/client-runtime/platform";
import type { fetchAuthSessionState } from "@starter/client-runtime/state/session";
import type { DesktopBridge } from "@starter/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";

type PrimaryEnvironmentAuthShape = (typeof PrimaryEnvironmentAuth)["Service"];

/** The server this window talks to, and how it proves who it is. */
export interface Backend {
  readonly httpBaseUrl: string;
  readonly auth: PrimaryEnvironmentAuthShape;
  readonly desktop: boolean;
}

/** The browser rides the session cookie, so it sends no bearer token. */
export const cookieAuth: PrimaryEnvironmentAuthShape = {
  bearerToken: Effect.succeedNone,
  refreshBearerToken: Effect.succeedNone,
};

/** The main process caches the bearer session and renews it on demand or before it expires. */
export function desktopAuth(bridge: DesktopBridge): PrimaryEnvironmentAuthShape {
  const fetchToken = (options?: { readonly forceRefresh?: boolean }) =>
    Effect.tryPromise({
      try: () => bridge.getLocalAuthToken(options),
      catch: () =>
        new ConnectionTransientError({
          reason: "remote-unavailable",
          detail: "The desktop app could not get a session for its local server.",
        }),
    }).pipe(Effect.map((result) => Option.some(Redacted.make(result.sessionToken))));
  return {
    bearerToken: fetchToken(),
    refreshBearerToken: fetchToken({ forceRefresh: true }),
  };
}

export function runBackend<A, E>(
  backend: Backend,
  effect: Effect.Effect<A, E, HttpClient.HttpClient>,
): Promise<A> {
  return Effect.runPromise(
    effect.pipe(
      Effect.provideService(PrimaryEnvironmentAuth, backend.auth),
      Effect.provide(FetchHttpClient.layer),
    ),
  );
}

type BackendRequestError = Effect.Error<ReturnType<typeof fetchAuthSessionState>>;

// A proxy in front of a backend that is still starting answers 502 to 504.
const SERVER_STARTING_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

function isServerStarting(error: BackendRequestError, retryOnTimeout: boolean): boolean {
  switch (error._tag) {
    case "EnvironmentHttpFetchError":
      return true;
    case "EnvironmentHttpTimeoutError":
      return retryOnTimeout;
    case "EnvironmentHttpStatusError":
      return SERVER_STARTING_STATUSES.has(error.status);
    default:
      return false;
  }
}

/** Retries a request for up to 15 seconds while the server is unreachable or still starting. */
export const retryWhileServerStarts = <A, E extends BackendRequestError, R>(
  request: Effect.Effect<A, E, R>,
  options?: { readonly retryOnTimeout?: boolean },
) =>
  request.pipe(
    Effect.retry({
      while: (error) => isServerStarting(error, options?.retryOnTimeout ?? true),
      schedule: Schedule.spaced("250 millis").pipe(Schedule.upTo({ duration: "15 seconds" })),
    }),
  );
