import { WS_TICKET_QUERY_PARAM } from "@starter/contracts";
import { makeAsyncRotatingFileSink } from "@starter/shared/logging";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Redactable from "effect/Redactable";
import * as References from "effect/References";

import * as ServerConfig from "./config.ts";

const LOG_FILE_MAX_BYTES = 10 * 1024 * 1024;
const LOG_FILE_MAX_FILES = 5;
const LOG_FILE_BATCH_WINDOW = "1 second";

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

// consolePretty collapses Cause fields via util.inspect; render them with Cause.pretty like standalone arguments.
const consoleLogger = (): Logger.Logger<unknown, void> => {
  const pretty = Logger.consolePretty();
  return Logger.make((options) =>
    pretty.log({
      ...options,
      message: Array.isArray(options.message)
        ? options.message.map((part) => redactMessage(prettyCauseFields(part)))
        : redactMessage(prettyCauseFields(options.message)),
      cause: redactCause(options.cause),
    }),
  );
};

function prettyCauseFields(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  // A message with its own redaction hook already decides how it prints.
  if (Redactable.isRedactable(value)) return value;
  // Copy descriptors to preserve symbols without invoking getters.
  const descriptors = Object.getOwnPropertyDescriptors(value);
  let changed = false;
  for (const descriptor of Object.values(descriptors)) {
    if ("value" in descriptor && Cause.isCause(descriptor.value)) {
      descriptor.value = redactCredentials(Cause.pretty(descriptor.value));
      changed = true;
    }
  }
  return changed ? Object.create(prototype, descriptors) : value;
}

type AsyncFileSink = Effect.Success<ReturnType<typeof makeAsyncRotatingFileSink>>;

const writeBatchedLines = Effect.fnUntraced(function* (
  sink: AsyncFileSink,
  lines: ReadonlyArray<string>,
) {
  let pendingLines: Array<string> = [];
  let pendingBytes = 0;

  const flush = Effect.gen(function* () {
    if (pendingLines.length === 0) return;
    const writtenLines = pendingLines;
    pendingLines = [];
    pendingBytes = 0;
    yield* sink.write(writtenLines.join(""));
  });

  for (const line of lines) {
    const bytes = Buffer.byteLength(line);
    if (pendingBytes > 0 && pendingBytes + bytes > LOG_FILE_MAX_BYTES) {
      yield* flush;
    }
    pendingLines.push(line);
    pendingBytes += bytes;
    if (pendingBytes >= LOG_FILE_MAX_BYTES) {
      yield* flush;
    }
  }
  yield* flush;
});

/**
 * NDJSON lines in a size-rotated file, so a crash report can include recent server history.
 * Lines are buffered and appended off the event loop once per window; closing the scope writes
 * what is left.
 */
const fileLogger = Effect.fn("ServerLogger.fileLogger")(function* (filePath: string) {
  const sink = yield* makeAsyncRotatingFileSink({
    filePath,
    maxBytes: LOG_FILE_MAX_BYTES,
    maxFiles: LOG_FILE_MAX_FILES,
  }).pipe(Effect.orDie);
  return yield* Logger.batched(
    Logger.make<unknown, string>((options) => {
      try {
        // Redacting the whole line also covers the cause and structured fields.
        return `${redactCredentials(Logger.formatJson.log(options))}\n`;
      } catch {
        // Serializing a field can throw, for example from a getter. A log call must not fail.
        return `${JSON.stringify({
          timestamp: options.date.toISOString(),
          level: options.logLevel.toUpperCase(),
          message: "A log record could not be serialized.",
        })}\n`;
      }
    }),
    {
      window: LOG_FILE_BATCH_WINDOW,
      flush: (lines) => writeBatchedLines(sink, lines).pipe(Effect.ignore),
    },
  );
});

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
