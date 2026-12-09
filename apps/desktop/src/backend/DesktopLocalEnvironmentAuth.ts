import {
  AuthBootstrapInput,
  AuthBootstrapResult,
  type DesktopLocalAuthBootstrapResult,
} from "@starter/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopBackendConfiguration from "./DesktopBackendConfiguration.ts";
import * as DesktopBackendManager from "./DesktopBackendManager.ts";

const BOOTSTRAP_PATH = "/api/auth/bootstrap";
// A backend busy right after readiness can drop a few exchanges.
const BOOTSTRAP_TRANSIENT_RETRY_TIMEOUT = Duration.seconds(60);
const BOOTSTRAP_TRANSIENT_RETRY_INTERVAL = Duration.millis(500);
const TRANSIENT_BOOTSTRAP_STATUS_CODES = new Set([502, 503, 504]);
// A stalled backend can accept the connection and never answer.
const BOOTSTRAP_ATTEMPT_TIMEOUT = Duration.seconds(10);
// Re-mint before expiry so the renderer never receives a token about to lapse.
const SESSION_REFRESH_MARGIN = Duration.minutes(5);

class DesktopLocalEnvironmentAuthSessionBootstrapError extends Schema.TaggedError<
  DesktopLocalEnvironmentAuthSessionBootstrapError,
  { readonly brand: unique symbol }
>()("DesktopLocalEnvironmentAuthSessionBootstrapError", { cause: Schema.Defect() }) {
  override get message(): string {
    return "Failed to create the local desktop bearer session.";
  }
}

class DesktopLocalEnvironmentAuthAttemptTimeoutError extends Schema.TaggedError<
  DesktopLocalEnvironmentAuthAttemptTimeoutError,
  { readonly brand: unique symbol }
>()("DesktopLocalEnvironmentAuthAttemptTimeoutError", {}) {
  override get message(): string {
    return "The local server did not answer the bearer session exchange in time.";
  }
}

export const DesktopLocalEnvironmentAuthError = Schema.Union([
  DesktopBackendManager.DesktopBackendNotReadyError,
  DesktopLocalEnvironmentAuthSessionBootstrapError,
]);
export type DesktopLocalEnvironmentAuthError = typeof DesktopLocalEnvironmentAuthError.Type;

export class DesktopLocalEnvironmentAuth extends Context.Service<
  DesktopLocalEnvironmentAuth,
  {
    readonly getBearerSession: (options?: {
      readonly forceRefresh?: boolean;
    }) => Effect.Effect<DesktopLocalAuthBootstrapResult, DesktopLocalEnvironmentAuthError>;
  }
>()("@starter/desktop/backend/DesktopLocalEnvironmentAuth") {}

const isAttemptTimeout = Schema.is(DesktopLocalEnvironmentAuthAttemptTimeoutError);

const isTransientBootstrapError = (error: unknown): boolean => {
  if (isAttemptTimeout(error)) return true;
  if (!HttpClientError.isHttpClientError(error)) return false;
  return (
    error.reason._tag === "TransportError" ||
    (error.reason._tag === "StatusCodeError" &&
      TRANSIENT_BOOTSTRAP_STATUS_CODES.has(error.reason.response.status))
  );
};

const encodeBootstrapInput = Schema.encodeEffect(AuthBootstrapInput);
const decodeBootstrapResult = HttpClientResponse.schemaBodyJson(AuthBootstrapResult);

const make = Effect.gen(function* () {
  const backend = yield* DesktopBackendManager.DesktopBackendManager;
  const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
  const { displayName } = yield* DesktopEnvironment.DesktopEnvironment;
  const httpClient = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const sessionRef = yield* Ref.make(
    Option.none<{
      readonly result: DesktopLocalAuthBootstrapResult;
      readonly expiresAtMs: number;
    }>(),
  );
  const mutex = yield* Semaphore.make(1);

  const exchange = Effect.gen(function* () {
    // Each attempt goes only to a backend that is currently ready, within the minting budget.
    const config = yield* backend.waitForReady(BOOTSTRAP_TRANSIENT_RETRY_TIMEOUT);
    const body = yield* encodeBootstrapInput({
      credential: yield* configuration.currentBootstrapToken,
      sessionMethod: "bearer-session-token",
      clientLabel: displayName,
    });
    const request = yield* HttpClientRequest.post(new URL(BOOTSTRAP_PATH, config.httpBaseUrl)).pipe(
      HttpClientRequest.bodyJson(body),
    );
    return yield* httpClient.execute(request).pipe(
      Effect.flatMap(decodeBootstrapResult),
      Effect.timeoutOrElse({
        duration: BOOTSTRAP_ATTEMPT_TIMEOUT,
        orElse: () => Effect.fail(new DesktopLocalEnvironmentAuthAttemptTimeoutError()),
      }),
    );
  });

  const mint = exchange.pipe(
    Effect.retry({
      while: isTransientBootstrapError,
      schedule: Schedule.spaced(BOOTSTRAP_TRANSIENT_RETRY_INTERVAL),
    }),
    Effect.timeout(BOOTSTRAP_TRANSIENT_RETRY_TIMEOUT),
    Effect.flatMap((result) =>
      result.sessionMethod === "bearer-session-token"
        ? Effect.succeed({
            result: {
              sessionToken: Redacted.value(result.sessionToken),
              expiresAt: DateTime.formatIso(result.expiresAt),
            },
            expiresAtMs: DateTime.toEpochMillis(result.expiresAt),
          })
        : Effect.fail(
            new DesktopLocalEnvironmentAuthSessionBootstrapError({
              cause: "The server issued a cookie session instead of a bearer token.",
            }),
          ),
    ),
    Effect.mapError((cause) =>
      cause._tag === "DesktopBackendNotReadyError" ||
      cause._tag === "DesktopLocalEnvironmentAuthSessionBootstrapError"
        ? cause
        : new DesktopLocalEnvironmentAuthSessionBootstrapError({ cause }),
    ),
  );

  const getBearerSession = (options?: { readonly forceRefresh?: boolean }) =>
    mutex
      .withPermits(1)(
        Effect.gen(function* () {
          if (options?.forceRefresh !== true) {
            const now = yield* Clock.currentTimeMillis;
            const cached = yield* Ref.get(sessionRef);
            if (
              Option.isSome(cached) &&
              cached.value.expiresAtMs - Duration.toMillis(SESSION_REFRESH_MARGIN) > now
            ) {
              return cached.value.result;
            }
          }
          const session = yield* mint;
          yield* Ref.set(sessionRef, Option.some(session));
          return session.result;
        }),
      )
      .pipe(Effect.withSpan("DesktopLocalEnvironmentAuth.getBearerSession"));

  return DesktopLocalEnvironmentAuth.of({ getBearerSession });
});

export const layer = Layer.effect(DesktopLocalEnvironmentAuth, make);
