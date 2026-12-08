import { RotatingFileSink } from "@starter/shared/logging";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as References from "effect/References";

import * as ServerConfig from "./config.ts";

const LOG_FILE_MAX_BYTES = 10 * 1024 * 1024;
const LOG_FILE_MAX_FILES = 5;

// Request logs carry the upgrade URL with its WebSocket ticket, and errors can quote headers.
const CREDENTIAL_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/([?&#](?:wsTicket|token)=)[^&#\s"']+/g, "$1[redacted]"],
  [/(Bearer\s+)[\w.~+/=-]+/gi, "$1[redacted]"],
];

export const redactCredentials = (text: string): string =>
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

const consoleLogger = (): Logger.Logger<unknown, void> => {
  const pretty = Logger.consolePretty();
  return Logger.make((options) =>
    pretty.log({ ...options, message: redactMessage(options.message) }),
  );
};

/** NDJSON lines in a size-rotated file, so a crash report can include recent server history. */
const fileLogger = (filePath: string): Logger.Logger<unknown, void> => {
  const sink = new RotatingFileSink({
    filePath,
    maxBytes: LOG_FILE_MAX_BYTES,
    maxFiles: LOG_FILE_MAX_FILES,
  });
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
