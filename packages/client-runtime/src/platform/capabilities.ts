import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";

import type { ConnectionAttemptError } from "../connection/model.ts";

/**
 * How this client proves itself to the primary environment. The browser leaves
 * the default and rides the session cookie; the desktop renderer supplies the
 * bearer token it received from the main process.
 */
export class PrimaryEnvironmentAuth extends Context.Reference<{
  readonly bearerToken: Effect.Effect<
    Option.Option<Redacted.Redacted<string>>,
    ConnectionAttemptError
  >;
  /** Called once after the server rejects the token; a new token retries the request. */
  readonly refreshBearerToken: Effect.Effect<
    Option.Option<Redacted.Redacted<string>>,
    ConnectionAttemptError
  >;
}>("@starter/client-runtime/platform/capabilities/PrimaryEnvironmentAuth", {
  defaultValue: () => ({
    bearerToken: Effect.succeedNone,
    refreshBearerToken: Effect.succeedNone,
  }),
}) {}
