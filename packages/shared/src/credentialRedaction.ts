import { WS_TICKET_QUERY_PARAM } from "@starter/contracts";
import * as Cause from "effect/Cause";

// WebSocket tickets and pairing tokens ride in URLs, and errors can quote an Authorization header.
// The value class stops at a backslash so the pattern also fits text that is already JSON-encoded.
const CREDENTIAL_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [
    new RegExp(`(^|[?&#"'\\s])(${WS_TICKET_QUERY_PARAM}|token)=[^&#"'\\\\\\s]*`, "g"),
    "$1$2=<redacted>",
  ],
  // Shorter than any session token, so prose such as "bearer session." stays readable.
  [/(Bearer\s+)[\w.~+/=-]{20,}/gi, "$1<redacted>"],
];

export const redactCredentials = (text: string): string =>
  CREDENTIAL_PATTERNS.reduce(
    (current, [pattern, replacement]) => current.replace(pattern, replacement),
    text,
  );

/** Effect's HTTP errors, including failed upgrades, put the request URL in their message. */
export const redactCauseCredentials = (cause: Cause.Cause<unknown>): Cause.Cause<unknown> => {
  if (cause.reasons.length === 0 || Cause.hasInterruptsOnly(cause)) return cause;
  const pretty = Cause.pretty(cause);
  const redacted = redactCredentials(pretty);
  return redacted === pretty ? cause : Cause.die(new Error(redacted));
};
