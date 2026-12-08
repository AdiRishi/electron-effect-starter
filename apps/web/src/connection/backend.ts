import { ConnectionTransientError } from "@starter/client-runtime/connection";
import { PrimaryEnvironmentAuth } from "@starter/client-runtime/platform";
import type { DesktopBridge } from "@starter/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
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

/** The main process caches the bearer session and renews it before it expires. */
export function desktopAuth(bridge: DesktopBridge): PrimaryEnvironmentAuthShape {
  const bearerToken = Effect.tryPromise({
    try: () => bridge.getLocalAuthToken(),
    catch: () =>
      new ConnectionTransientError({
        reason: "remote-unavailable",
        detail: "The desktop app could not get a session for its local server.",
      }),
  }).pipe(Effect.map((result) => Option.some(Redacted.make(result.sessionToken))));
  return { bearerToken, refreshBearerToken: bearerToken };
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
