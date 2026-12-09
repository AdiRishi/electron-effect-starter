import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopObservability from "./DesktopObservability.ts";

const DesktopBackendChildLogRecord = Schema.Struct({
  message: Schema.String,
  level: Schema.Literals(["INFO", "ERROR"]),
  timestamp: Schema.String,
  annotations: Schema.Record(Schema.String, Schema.Unknown),
});

const decodeDesktopBackendChildLogRecord = Schema.decodeEffect(
  Schema.fromJsonString(DesktopBackendChildLogRecord),
);

const environmentInput = (baseDir: string) =>
  ({
    dirname: "/repo/apps/desktop/dist-electron",
    homeDirectory: baseDir,
    platform: "darwin",
    appVersion: "1.2.3",
    appPath: "/repo",
    isPackaged: false,
    resourcesPath: "/repo/resources",
    electronVersion: "45.0.0",
  }) satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const layerEnvironmentFor = (
  baseDir: string,
  isDevelopment = true,
  env: Readonly<Record<string, string | undefined>> = {},
) =>
  DesktopEnvironment.layer(environmentInput(baseDir)).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        DesktopConfig.layerTest({
          STARTER_HOME: baseDir,
          VITE_DEV_SERVER_URL: isDevelopment ? "http://127.0.0.1:5733" : undefined,
          ...env,
        }),
      ),
    ),
  );

const TraceRecordLine = Schema.Struct({
  name: Schema.String,
  events: Schema.Array(Schema.Struct({ name: Schema.String })),
});

const decodeTraceRecordLine = Schema.decodeUnknownSync(Schema.fromJsonString(TraceRecordLine));

interface ExportedRequest {
  readonly url: string;
  readonly body: string;
}

const layerCollector = (requests: Array<ExportedRequest>) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        requests.push({
          url: request.url,
          body:
            request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "",
        });
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }));
      }),
    ),
  );

// A developer's own OTEL_* variables would otherwise pick the endpoint.
const layerHost = (
  requests: Array<ExportedRequest> = [],
  env: Readonly<Record<string, string>> = {},
) =>
  Layer.mergeAll(
    NodeServices.layer,
    layerCollector(requests),
    ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
  );

const runTraced = (layerEnvironment: ReturnType<typeof layerEnvironmentFor>) =>
  Effect.scoped(
    Effect.logInfo("desktop log inside a span").pipe(
      Effect.withSpan("desktop-trace-test"),
      Effect.provide(DesktopObservability.layer.pipe(Layer.provideMerge(layerEnvironment))),
    ),
  );

describe("DesktopObservability", () => {
  it.effect("buffers backend child output and persists it only when a failure is reported", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "starter-desktop-backend-output-log-test-",
      });
      const layerEnvironment = layerEnvironmentFor(baseDir, false);
      const logPath = yield* Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        return environment.path.join(environment.logDir, "server-child.log");
      }).pipe(Effect.provide(layerEnvironment));

      yield* Effect.gen(function* () {
        const outputLog = yield* DesktopObservability.DesktopBackendOutputLog;
        yield* outputLog.beginSession({
          details: "pid=123 port=3773 cwd=/repo",
        });
        yield* outputLog.writeOutputChunk("stdout", new TextEncoder().encode("hello server\n"));
        assert.isFalse(yield* fileSystem.exists(logPath));
        yield* outputLog.persistFailure({ details: "code=1" });
        yield* outputLog.beginSession({ details: "pid=456" });
        yield* outputLog.writeOutputChunk("stderr", new TextEncoder().encode("normal shutdown\n"));
        yield* outputLog.discardSession;
      }).pipe(
        Effect.annotateLogs({ runId: "test-run" }),
        Effect.provide(DesktopObservability.layer.pipe(Layer.provideMerge(layerEnvironment))),
      );

      const log = yield* fileSystem.readFileString(logPath);
      const lines = log.trimEnd().split("\n");
      const start = yield* decodeDesktopBackendChildLogRecord(lines[0] ?? "");
      const output = yield* decodeDesktopBackendChildLogRecord(lines[1] ?? "");
      const end = yield* decodeDesktopBackendChildLogRecord(lines[2] ?? "");

      assert.equal(lines.length, 3);
      assert.equal(start.message, "backend child process failure output start");
      assert.equal(start.level, "ERROR");
      assert.equal(start.annotations.component, "desktop-backend-child");
      assert.equal(start.annotations.runId, "test-run");
      assert.equal(start.annotations.phase, "START");
      assert.equal(start.annotations.details, "pid=123 port=3773 cwd=/repo");

      assert.equal(output.message, "backend child process output");
      assert.equal(output.level, "INFO");
      assert.equal(output.annotations.component, "desktop-backend-child");
      assert.equal(output.annotations.runId, "test-run");
      assert.equal(output.annotations.stream, "stdout");
      assert.equal(output.annotations.text, "hello server\n");

      assert.equal(end.message, "backend child process failure output end");
      assert.equal(end.level, "ERROR");
      assert.equal(end.annotations.phase, "END");
      assert.equal(end.annotations.details, "code=1");
    }).pipe(Effect.scoped, Effect.provide(layerHost())),
  );

  it.effect("retains only the last mebibyte of backend child output", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "starter-desktop-backend-output-bound-test-",
      });
      const layerEnvironment = layerEnvironmentFor(baseDir, false);
      const logPath = yield* Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        return environment.path.join(environment.logDir, "server-child.log");
      }).pipe(Effect.provide(layerEnvironment));
      const maxBufferedBytes = 1024 * 1024;
      const discardedPrefixBytes = 128;
      const output = new Uint8Array(maxBufferedBytes + discardedPrefixBytes);
      output.fill("x".charCodeAt(0));
      output.fill("y".charCodeAt(0), 0, discardedPrefixBytes);
      output.set(new TextEncoder().encode("échec\n"), discardedPrefixBytes - 1);

      yield* Effect.scoped(
        Effect.gen(function* () {
          const outputLog = yield* DesktopObservability.DesktopBackendOutputLog;
          yield* outputLog.beginSession({ details: "pid=123" });
          const pipeReadBytes = 64 * 1024;
          for (let offset = 0; offset < output.length; offset += pipeReadBytes) {
            yield* outputLog.writeOutputChunk(
              "stderr",
              output.subarray(offset, offset + pipeReadBytes),
            );
          }
          yield* outputLog.persistFailure({ details: "code=1" });
          yield* outputLog.beginSession({ details: "pid=456" });
          yield* outputLog.writeOutputChunk("stderr", output);
          yield* outputLog.persistFailure({ details: "code=1" });
          const err = (...bytes: Array<number>) =>
            outputLog.writeOutputChunk("stderr", Uint8Array.of(...bytes));
          const out = (reads: number) =>
            outputLog
              .writeOutputChunk("stdout", Uint8Array.of(0x7a))
              .pipe(Effect.repeat({ times: reads - 1 }));
          yield* outputLog.beginSession({ details: "pid=789" });
          yield* Effect.all([err(0xf0), err(0x9f), out(254), err(0x98, 0x80, 0x6f, 0x6b)]);
          yield* outputLog.persistFailureSnapshot({ details: "evicted lead byte" });
          yield* Effect.all([err(0xc3), out(256), err(0xa9, 0x6f, 0x6b)]);
          yield* outputLog.persistFailure({ details: "code=1" });
        }).pipe(
          Effect.provide(DesktopObservability.layer.pipe(Layer.provideMerge(layerEnvironment))),
        ),
      );

      const records = yield* Effect.forEach(
        (yield* fileSystem.readFileString(logPath)).trimEnd().split("\n"),
        (line) => decodeDesktopBackendChildLogRecord(line),
      );
      const text = records
        .filter((record) => record.annotations.stream === "stderr")
        .map((record) => String(record.annotations.text))
        .join("");
      assert.equal(text.split("\n", 1)[0], "chec");
      assert.equal(new TextEncoder().encode(text).byteLength, 2 * (maxBufferedBytes - 1) + 4);
      assert.isFalse(text.includes("y"));
    }).pipe(Effect.scoped, Effect.provide(layerHost())),
  );
  it.effect("writes spans and the logs inside them to the desktop trace file", () => {
    const requests: Array<ExportedRequest> = [];
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "starter-desktop-trace-test-",
      });
      const layerEnvironment = layerEnvironmentFor(baseDir);
      const tracePath = yield* Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        return environment.path.join(environment.logDir, "desktop.trace.ndjson");
      }).pipe(Effect.provide(layerEnvironment));

      yield* runTraced(layerEnvironment);

      const records = (yield* fileSystem.readFileString(tracePath))
        .trim()
        .split("\n")
        .map((line) => decodeTraceRecordLine(line));
      assert.deepStrictEqual(records, [
        { name: "desktop-trace-test", events: [{ name: "desktop log inside a span" }] },
      ]);
      assert.lengthOf(requests, 0);
    }).pipe(Effect.scoped, Effect.provide(layerHost(requests)));
  });

  it.effect("exports spans to STARTER_OTLP_TRACES_URL", () => {
    const requests: Array<ExportedRequest> = [];
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "starter-desktop-otlp-test-",
      });

      yield* runTraced(
        layerEnvironmentFor(baseDir, true, {
          STARTER_OTLP_TRACES_URL: "https://collector.example.com/v1/traces",
        }),
      );

      assert.deepStrictEqual(
        requests.map((request) => request.url),
        ["https://collector.example.com/v1/traces"],
      );
      assert.include(requests[0]?.body, "desktop-trace-test");
      assert.include(requests[0]?.body, "electron-effect-starter-desktop");
    }).pipe(Effect.scoped, Effect.provide(layerHost(requests)));
  });

  it.effect("stops every export when the OpenTelemetry SDK is disabled", () => {
    const requests: Array<ExportedRequest> = [];
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "starter-desktop-observability-test-",
      });

      yield* runTraced(
        layerEnvironmentFor(baseDir, true, {
          STARTER_OTLP_TRACES_URL: "https://collector.example.com/v1/traces",
        }),
      );

      assert.lengthOf(requests, 0);
    }).pipe(Effect.scoped, Effect.provide(layerHost(requests, { OTEL_SDK_DISABLED: "true" })));
  });
});
