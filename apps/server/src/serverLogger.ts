import { WS_TICKET_QUERY_PARAM } from "@starter/contracts";
import { RotatingFileSink } from "@starter/shared/logging";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as References from "effect/References";

import * as ServerConfig from "./config.ts";

const LOG_FILE_MAX_BYTES = 10 * 1024 * 1024;
const LOG_FILE_MAX_FILES = 5;

// Request logs carry the upgrade URL with its WebSocket ticket, and errors can quote headers.
const CREDENTIAL_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [new RegExp(`([?&#](?:${WS_TICKET_QUERY_PARAM}|token)=)[^&#\\s"']+`, "g"), "$1[redacted]"],
  [/(Bearer\s+)[\w.~+/=-]+/gi, "$1[redacted]"],
];

const redactCredentials = (text: string): string =>
  CREDENTIAL_PATTERNS.reduce(
    (current, [pattern, replacement]) => current.replace(pattern, replacement),
    text,
  );

const redactMessage = (message: unknown): unknown =>
  typeof message === "string"
    ? redactCredentials(message)
    : Array.isArray(message)
      ? message.map(redactMessage)
      : message;

// A failure's message, such as an HTTP error quoting the request URL, can carry a credential.
const redactCause = (cause: Cause.Cause<unknown>): Cause.Cause<unknown> => {
  if (cause.reasons.length === 0 || Cause.hasInterruptsOnly(cause)) return cause;
  const pretty = Cause.pretty(cause);
  const redacted = redactCredentials(pretty);
  return redacted === pretty ? cause : Cause.die(new Error(redacted));
};

const consoleLogger = (): Logger.Logger<unknown, void> => {
  const pretty = Logger.consolePretty();
  return Logger.make((options) =>
    pretty.log({
      ...options,
      message: redactMessage(options.message),
      cause: redactCause(options.cause),
    }),
  );
};

/** NDJSON lines in a size-rotated file, so a crash report can include recent server history. */
const fileLogger = (filePath: string): Logger.Logger<unknown, void> => {
  const sink = new RotatingFileSink({
    filePath,
    maxBytes: LOG_FILE_MAX_BYTES,
    maxFiles: LOG_FILE_MAX_FILES,
  });
  // Redacting the whole line also covers the cause and structured fields.
  return Logger.make((options) => {
    sink.write(`${redactCredentials(Logger.formatJson.log(options))}\n`);
  });
};

export const layer = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  return Layer.mergeAll(
    // Logger.layer replaces the whole set; name every logger here.
    Logger.layer([consoleLogger(), fileLogger(config.serverLogPath), Logger.tracerLogger], {
      mergeWithExisting: false,
    }),
    Layer.succeed(References.MinimumLogLevel, config.logLevel),
  );
}).pipe(Layer.unwrap);
