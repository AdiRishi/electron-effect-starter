import { makeAsyncRotatingFileSink, RotatingFileSink } from "@starter/shared/logging";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";

export const DESKTOP_LOG_FILE_MAX_BYTES = 10 * 1024 * 1024;
export const DESKTOP_LOG_FILE_MAX_FILES = 10;
const BACKEND_OUTPUT_BUFFER_MAX_BYTES = 1024 * 1024;
const BACKEND_OUTPUT_BUFFER_MAX_CHUNKS = 256;

export type DesktopLogAnnotations = Record<string, unknown>;

export interface DesktopComponentLogger {
  readonly annotate: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    annotations?: DesktopLogAnnotations,
  ) => Effect.Effect<A, E, R>;
  readonly logDebug: (message: string, annotations?: DesktopLogAnnotations) => Effect.Effect<void>;
  readonly logInfo: (message: string, annotations?: DesktopLogAnnotations) => Effect.Effect<void>;
  readonly logWarning: (
    message: string,
    annotations?: DesktopLogAnnotations,
  ) => Effect.Effect<void>;
  readonly logError: (message: string, annotations?: DesktopLogAnnotations) => Effect.Effect<void>;
}

export function makeComponentLogger(component: string): DesktopComponentLogger {
  const annotate: DesktopComponentLogger["annotate"] = (effect, annotations) =>
    effect.pipe(Effect.annotateLogs({ component, ...annotations }));

  return {
    annotate,
    logDebug: (message, annotations) => annotate(Effect.logDebug(message), annotations),
    logInfo: (message, annotations) => annotate(Effect.logInfo(message), annotations),
    logWarning: (message, annotations) => annotate(Effect.logWarning(message), annotations),
    logError: (message, annotations) => annotate(Effect.logError(message), annotations),
  };
}

type OutputStream = "stdout" | "stderr";

/**
 * Keeps the current backend run's recent output in memory and writes it to `server-child.log`
 * only when the run fails, so healthy runs cost no disk writes.
 */
export class DesktopBackendOutputLog extends Context.Service<
  DesktopBackendOutputLog,
  {
    readonly beginSession: (input: { readonly details: string }) => Effect.Effect<void>;
    readonly writeOutputChunk: (stream: OutputStream, chunk: Uint8Array) => Effect.Effect<void>;
    readonly persistFailureSnapshot: (input: { readonly details: string }) => Effect.Effect<void>;
    readonly persistFailure: (input: { readonly details: string }) => Effect.Effect<void>;
    readonly discardSession: Effect.Effect<void>;
  }
>()("@starter/desktop/app/DesktopObservability/DesktopBackendOutputLog") {}

interface BufferedOutputChunk {
  readonly stream: OutputStream;
  readonly chunk: Uint8Array;
  readonly offset: number;
}

export interface BackendOutputSession {
  readonly runId: string;
  readonly startDetails: string;
  readonly chunks: ReadonlyArray<BufferedOutputChunk>;
  readonly byteLength: number;
  // Continuation bytes still to drop at a trimmed stream's start, up to a whole character's tail.
  readonly orphanBytes: Readonly<Record<OutputStream, number>>;
}

export function appendBoundedOutputChunk(
  session: BackendOutputSession,
  stream: OutputStream,
  chunk: Uint8Array,
): BackendOutputSession {
  if (chunk.byteLength === 0) return session;

  const retainedChunk =
    chunk.byteLength > BACKEND_OUTPUT_BUFFER_MAX_BYTES
      ? chunk.slice(chunk.byteLength - BACKEND_OUTPUT_BUFFER_MAX_BYTES)
      : chunk.slice();
  const chunks = [...session.chunks, { stream, chunk: retainedChunk, offset: 0 }];
  const trimmedStreams = new Set<OutputStream>();
  if (retainedChunk.byteLength < chunk.byteLength) trimmedStreams.add(stream);
  let byteLength = session.byteLength + retainedChunk.byteLength;
  let overflow = Math.max(0, byteLength - BACKEND_OUTPUT_BUFFER_MAX_BYTES);
  let firstRetainedIndex = 0;

  while (overflow > 0) {
    const first = chunks[firstRetainedIndex];
    if (!first) break;
    trimmedStreams.add(first.stream);
    const retainedByteLength = first.chunk.byteLength - first.offset;
    if (retainedByteLength <= overflow) {
      overflow -= retainedByteLength;
      byteLength -= retainedByteLength;
      firstRetainedIndex += 1;
      continue;
    }
    chunks[firstRetainedIndex] = { ...first, offset: first.offset + overflow };
    byteLength -= overflow;
    overflow = 0;
  }

  const excessChunks = Math.max(
    0,
    chunks.length - firstRetainedIndex - BACKEND_OUTPUT_BUFFER_MAX_CHUNKS,
  );
  for (let index = firstRetainedIndex; index < firstRetainedIndex + excessChunks; index += 1) {
    const excess = chunks[index];
    if (!excess) continue;
    trimmedStreams.add(excess.stream);
    byteLength -= excess.chunk.byteLength - excess.offset;
  }
  firstRetainedIndex += excessChunks;

  const orphanBytes = { ...session.orphanBytes };
  for (const trimmedStream of trimmedStreams) orphanBytes[trimmedStream] = 3;
  const retained = chunks.slice(firstRetainedIndex);
  for (const [index, output] of retained.entries()) {
    if (orphanBytes.stdout === 0 && orphanBytes.stderr === 0) break;
    let offset = output.offset;
    while (orphanBytes[output.stream] > 0 && offset < output.chunk.byteLength) {
      if (((output.chunk[offset] ?? 0) & 0xc0) !== 0x80) {
        orphanBytes[output.stream] = 0;
        break;
      }
      offset += 1;
      orphanBytes[output.stream] -= 1;
    }
    if (offset === output.offset) continue;
    byteLength -= offset - output.offset;
    retained[index] = { ...output, offset };
  }

  return { ...session, chunks: retained, byteLength, orphanBytes };
}

const sanitizeLogValue = (value: string): string => value.replace(/\s+/g, " ").trim();

const BackendChildLogRecord = Schema.fromJsonString(
  Schema.Struct({
    message: Schema.String,
    level: Schema.Literals(["INFO", "ERROR"]),
    timestamp: Schema.String,
    annotations: Schema.Record(Schema.String, Schema.Unknown),
  }),
);
const encodeBackendChildLogRecord = Schema.encodeEffect(BackendChildLogRecord);

const currentDesktopRunId = Effect.gen(function* () {
  const annotations = yield* References.CurrentLogAnnotations;
  const runId = annotations.runId;
  return typeof runId === "string" && runId.length > 0 ? runId : "unknown";
});

const layerBackendOutputLog = Layer.effect(
  DesktopBackendOutputLog,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const sink = yield* makeAsyncRotatingFileSink({
      filePath: environment.path.join(environment.logDir, "server-child.log"),
      maxBytes: DESKTOP_LOG_FILE_MAX_BYTES,
      maxFiles: DESKTOP_LOG_FILE_MAX_FILES,
    }).pipe(Effect.option);
    const sessionRef = yield* Ref.make(Option.none<BackendOutputSession>());

    const writeRecord = Effect.fnUntraced(
      function* (message: string, level: "INFO" | "ERROR", annotations: DesktopLogAnnotations) {
        if (Option.isNone(sink)) return;
        const timestamp = DateTime.formatIso(yield* DateTime.now);
        const encoded = yield* encodeBackendChildLogRecord({
          message,
          level,
          timestamp,
          annotations: { component: "desktop-backend-child", ...annotations },
        });
        yield* sink.value.write(`${encoded}\n`);
      },
      Effect.ignore({ log: true }),
    );

    const writeFailure = Effect.fn("desktop.observability.backendOutput.writeFailure")(function* (
      session: BackendOutputSession,
      details: string,
      terminal: boolean,
    ) {
      yield* writeRecord("backend child process failure output start", "ERROR", {
        runId: session.runId,
        phase: "START",
        details: session.startDetails,
      });
      // Pipe reads can split a UTF-8 character, so each stream decodes across its chunks.
      // A snapshot leaves a trailing partial character for the next read to complete.
      const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
      const lastIndex = {
        stdout: session.chunks.findLastIndex((output) => output.stream === "stdout"),
        stderr: session.chunks.findLastIndex((output) => output.stream === "stderr"),
      };
      for (const [index, output] of session.chunks.entries()) {
        yield* writeRecord(
          "backend child process output",
          output.stream === "stderr" ? "ERROR" : "INFO",
          {
            runId: session.runId,
            stream: output.stream,
            text: decoders[output.stream].decode(output.chunk.subarray(output.offset), {
              stream: !terminal || index !== lastIndex[output.stream],
            }),
          },
        );
      }
      yield* writeRecord("backend child process failure output end", "ERROR", {
        runId: session.runId,
        phase: "END",
        details: sanitizeLogValue(details),
      });
    });

    return DesktopBackendOutputLog.of({
      beginSession: Effect.fn("desktop.observability.backendOutput.beginSession")(function* ({
        details,
      }) {
        const runId = yield* currentDesktopRunId;
        yield* Ref.set(
          sessionRef,
          Option.some({
            runId,
            startDetails: sanitizeLogValue(details),
            chunks: [],
            byteLength: 0,
            orphanBytes: { stdout: 0, stderr: 0 },
          }),
        );
      }),
      writeOutputChunk: Effect.fnUntraced(function* (stream, chunk) {
        if (environment.isDevelopment) {
          yield* Effect.sync(() => {
            (stream === "stderr" ? process.stderr : process.stdout).write(chunk);
          }).pipe(Effect.ignore);
        }
        yield* Ref.update(
          sessionRef,
          Option.map((session) => appendBoundedOutputChunk(session, stream, chunk)),
        );
      }),
      persistFailureSnapshot: Effect.fn(
        "desktop.observability.backendOutput.persistFailureSnapshot",
      )(function* ({ details }) {
        const session = yield* Ref.get(sessionRef);
        if (Option.isSome(session)) yield* writeFailure(session.value, details, false);
      }),
      persistFailure: Effect.fn("desktop.observability.backendOutput.persistFailure")(function* ({
        details,
      }) {
        const session = yield* Ref.getAndSet(sessionRef, Option.none());
        if (Option.isSome(session)) yield* writeFailure(session.value, details, true);
      }),
      discardSession: Ref.set(sessionRef, Option.none()),
    });
  }),
);

// The desktop log writes synchronously so records logged just before exit reach the file.
const layerLogger = Layer.unwrap(
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    // An unwritable log directory leaves the console logger in place.
    const fileLogger = yield* Effect.sync(() => {
      try {
        const sink = new RotatingFileSink({
          filePath: environment.path.join(environment.logDir, "desktop.log"),
          maxBytes: DESKTOP_LOG_FILE_MAX_BYTES,
          maxFiles: DESKTOP_LOG_FILE_MAX_FILES,
        });
        return Option.some(Logger.map(Logger.formatJson, (line) => sink.write(`${line}\n`)));
      } catch {
        return Option.none();
      }
    });
    return Logger.layer(
      Option.match(fileLogger, {
        onNone: () => [Logger.consolePretty()],
        onSome: (logger) => [Logger.consolePretty(), logger],
      }),
    );
  }),
);

export const layer = Layer.mergeAll(
  layerBackendOutputLog,
  layerLogger,
  Layer.succeed(References.MinimumLogLevel, "Info"),
);
