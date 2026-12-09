// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import { assert, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  DesktopBackendBootstrap,
  type DesktopBackendBootstrap as DesktopBackendBootstrapValue,
} from "@starter/contracts";
import * as NetService from "@starter/shared/Net";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@starter/shared/HostProcess";
import { DEFAULT_SIGNAL_EXPORT } from "@starter/shared/observability";
import * as OtelEnvironment from "@starter/shared/otelEnvironment";
import { deriveServerPaths } from "../config.ts";
import { acquireServerOwnership } from "../serverOwnership.ts";
import { resolveLocalOrigin } from "../serverRuntimeState.ts";
import { type CliServerFlags, resolveServerConfig } from "./config.ts";

const encodeDesktopBootstrap = Schema.encodeEffect(Schema.fromJsonString(DesktopBackendBootstrap));
const encodeUnknownJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const makeDesktopBootstrap = (
  overrides: Partial<DesktopBackendBootstrapValue> = {},
): DesktopBackendBootstrapValue => ({
  port: 4888,
  stateDir: "/tmp/starter-bootstrap-home",
  host: "127.0.0.1",
  desktopBootstrapSecret: "desktop-bootstrap-secret",
  desktopReadinessSecret: "desktop-readiness-secret",
  ...overrides,
});

const liveProcess = Effect.acquireRelease(
  Effect.promise(async () => {
    const child = NodeChildProcess.spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    await NodeEvents.EventEmitter.once(child, "spawn");
    return child;
  }),
  (child) =>
    Effect.promise(async () => {
      const exited = NodeEvents.EventEmitter.once(child, "exit");
      child.kill();
      await exited;
    }),
);

const layerEmptyEnv = ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }));

it.layer(NodeServices.layer)("cli config resolution", (it) => {
  const defaultObservabilityConfig = {
    traceMinLevel: "Info",
    traceTimingEnabled: true,
    traceBatchWindowMs: 1_000,
    traceMaxBytes: 10 * 1024 * 1024,
    traceMaxFiles: 10,
    otlpTracesUrl: undefined,
    otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
    otelEnvironment: OtelEnvironment.none,
  } as const;

  const openBootstrapFd = Effect.fn(function* (payload: DesktopBackendBootstrapValue) {
    const fs = yield* FileSystem.FileSystem;
    const filePath = yield* fs.makeTempFileScoped({
      prefix: "starter-bootstrap-",
      suffix: ".ndjson",
    });
    const encoded = yield* encodeDesktopBootstrap(payload);
    yield* fs.writeFileString(filePath, `${encoded}\n`);
    return yield* Effect.acquireRelease(
      Effect.sync(() => NodeFS.openSync(filePath, "r")),
      // Windows cannot reopen the fd through /proc or /dev/fd, so the reader closes it.
      (fd) =>
        Effect.sync(() => {
          try {
            NodeFS.closeSync(fd);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EBADF") throw error;
          }
        }),
    );
  });

  const minimalWebFlags = (baseDir: string): CliServerFlags => ({
    mode: Option.some("web" as const),
    port: Option.some(3773),
    host: Option.none<string>(),
    baseDir: Option.some(baseDir),
    devUrl: Option.none<URL>(),
    noBrowser: Option.none<boolean>(),
    bootstrapFd: Option.none<number>(),
    logWebSocketEvents: Option.none<boolean>(),
  });

  it.effect("keeps stale records and supervised startup out of the manual launch preflight", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "starter-cli-preflight-" });
      const child = yield* liveProcess;
      assert(child.pid !== undefined);
      for (const [name, pid, mode] of [
        ["stale", 2_147_483_647, "web"],
        ["own-pid", process.pid, "web"],
        ["desktop", child.pid, "desktop"],
      ] as const) {
        const baseDir = path.join(root, name);
        const stateDir = path.join(baseDir, "userdata");
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(stateDir, "server-runtime.json"),
          yield* encodeUnknownJson({
            version: 1,
            pid,
            host: "127.0.0.1",
            port: 3773,
            origin: "http://127.0.0.1:3773",
            startedAt: "2026-10-01T00:00:00.000Z",
            serverVersion: "0.0.0",
          }),
        );
        const configResult = yield* resolveServerConfig(
          {
            ...minimalWebFlags(baseDir),
            mode: Option.some(mode),
            port: Option.some(8788),
          },
          Option.none(),
          { startupPresentation: "browser" },
        ).pipe(Effect.provide(Layer.merge(NetService.layer, layerEmptyEnv)), Effect.result);
        assert(Result.isSuccess(configResult));
      }
    }),
  );

  const acquireOwnership = (baseDir: string) =>
    acquireServerOwnership({
      stateDir: `${baseDir}/userdata`,
      runtimeStatePath: `${baseDir}/userdata/server-runtime.json`,
    }).pipe(Effect.provide(NodeCrypto.layer));

  const resolveManualWebLaunch = (baseDir: string) =>
    resolveServerConfig(minimalWebFlags(baseDir), Option.none(), {
      startupPresentation: "browser",
    }).pipe(
      Effect.provide(Layer.merge(NetService.layer, layerEmptyEnv)),
      Effect.mapError(String),
      Effect.result,
    );

  it.effect("refuses a manual web launch while a lock-aware server owns the state directory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "starter-cli-preflight-live-" });
      const child = yield* liveProcess;
      assert(child.pid !== undefined);
      const owner = yield* acquireOwnership(baseDir);
      yield* owner.publish({
        version: 1,
        pid: child.pid,
        host: "127.0.0.1",
        port: 3773,
        origin: "http://127.0.0.1:3773",
        startedAt: "2026-10-01T00:00:00.000Z",
        serverVersion: "0.0.0",
      });
      const result = yield* resolveManualWebLaunch(baseDir).pipe(
        Effect.provideService(HostProcess.ExecutablePath, "/opt/node/bin/node"),
      );
      assert(Result.isFailure(result));
      expect(result.failure).toContain("A server is already running");
      expect(result.failure).toContain(`pid ${child.pid}`);
      expect(result.failure).toMatch(/Run `\/opt\/node\/bin\/node \S+ pair`/);
    }),
  );

  it.effect(
    "allows a manual web launch when a lock-aware record's PID was reused by an unrelated process",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({
          prefix: "starter-cli-preflight-reused-",
        });
        const child = yield* liveProcess;
        assert(child.pid !== undefined);
        // The killed server's lock file stays behind, released.
        yield* Effect.scoped(acquireOwnership(baseDir));
        yield* fs.writeFileString(
          path.join(baseDir, "userdata", "server-runtime.json"),
          yield* encodeUnknownJson({
            version: 1,
            pid: child.pid,
            ownerId: "4ec9f94a-0000-4000-8000-000000000000",
            host: "127.0.0.1",
            port: 3773,
            origin: "http://127.0.0.1:3773",
            startedAt: "2026-10-01T00:00:00.000Z",
            serverVersion: "0.0.0",
          }),
        );
        const result = yield* resolveManualWebLaunch(baseDir);
        assert(Result.isSuccess(result));
      }),
  );

  it.effect("applies flag then env precedence over bootstrap envelope values", () =>
    Effect.gen(function* () {
      const stateDir = "/tmp/starter-bootstrap-home";
      const fd = yield* openBootstrapFd(
        makeDesktopBootstrap({
          port: 4888,
          host: "127.0.0.2",
          stateDir,
        }),
      );
      const derivedPaths = yield* deriveServerPaths(stateDir);

      const resolved = yield* resolveServerConfig(
        {
          mode: Option.none(),
          port: Option.some(8788),
          host: Option.some("127.0.0.1"),
          baseDir: Option.none(),
          devUrl: Option.none(),
          noBrowser: Option.none(),
          bootstrapFd: Option.none(),
          logWebSocketEvents: Option.none(),
        },
        Option.some("Debug"),
        { startupPresentation: "browser" },
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  STARTER_MODE: "web",
                  STARTER_BOOTSTRAP_FD: String(fd),
                  STARTER_NO_BROWSER: "true",
                  STARTER_LOG_WS_EVENTS: "true",
                },
              }),
            ),
            NetService.layer,
          ),
        ),
      );

      expect(resolved).toEqual({
        logLevel: "Debug",
        ...defaultObservabilityConfig,
        mode: "web",
        port: 8788,
        ...derivedPaths,
        host: "127.0.0.1",
        staticDir: resolved.staticDir,
        devUrl: undefined,
        devAllowedOrigins: [],
        noBrowser: true,
        startupPresentation: "browser",
        desktopBootstrapSecret: "desktop-bootstrap-secret",
        desktopReadinessSecret: "desktop-readiness-secret",
        controlFd: undefined,
        logWebSocketEvents: true,
      });
    }),
  );

  it.effect("forces noBrowser for headless startup presentation", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const baseDir = join(NodeOS.tmpdir(), "starter-cli-config-headless-base");
      const derivedPaths = yield* deriveServerPaths(join(baseDir, "userdata"));

      const resolved = yield* resolveServerConfig(minimalWebFlags(baseDir), Option.none(), {
        startupPresentation: "headless",
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: { STARTER_NO_BROWSER: "false" } })),
            NetService.layer,
          ),
        ),
      );

      expect(resolved).toEqual({
        logLevel: "Info",
        ...defaultObservabilityConfig,
        mode: "web",
        port: 3773,
        ...derivedPaths,
        host: "127.0.0.1",
        staticDir: resolved.staticDir,
        devUrl: undefined,
        devAllowedOrigins: [],
        noBrowser: true,
        startupPresentation: "headless",
        desktopBootstrapSecret: undefined,
        desktopReadinessSecret: undefined,
        controlFd: undefined,
        logWebSocketEvents: false,
      });
    }),
  );

  const layerPortSelector = (selected: Array<readonly [number, string | undefined]>) =>
    Layer.mock(NetService.NetService)({
      findAvailablePort: (preferred, host) =>
        Effect.sync(() => {
          selected.push([preferred, host]);
          return 50_123;
        }),
    });

  it.effect("binds, selects a port for and announces 127.0.0.1 when the host is localhost", () =>
    Effect.gen(function* () {
      const baseDir = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) =>
          fs.makeTempDirectoryScoped({ prefix: "starter-cli-localhost-host-" }),
        ),
      );
      const selected: Array<readonly [number, string | undefined]> = [];
      const config = yield* resolveServerConfig(
        { ...minimalWebFlags(baseDir), port: Option.none(), host: Option.some("localhost") },
        Option.none(),
        { startupPresentation: "browser" },
      ).pipe(Effect.provide(Layer.merge(layerPortSelector(selected), layerEmptyEnv)));

      expect(config.host).toBe("127.0.0.1");
      expect(selected.map(([, host]) => host)).toEqual(["127.0.0.1"]);
      expect(resolveLocalOrigin(config.host, config.port)).toBe("http://127.0.0.1:50123");
    }),
  );

  it.effect("uses the automatic port selector only when no port is configured", () =>
    Effect.gen(function* () {
      const baseDir = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "starter-cli-auto-port-" })),
      );
      const selected: Array<readonly [number, string | undefined]> = [];
      const resolvePort = (flags: {
        readonly mode?: Option.Option<"web" | "desktop">;
        readonly port: Option.Option<number>;
        readonly host?: Option.Option<string>;
      }) =>
        resolveServerConfig({ ...minimalWebFlags(baseDir), ...flags }, Option.none(), {
          startupPresentation: "browser",
        }).pipe(
          Effect.map((config) => config.port),
          Effect.provide(Layer.merge(layerPortSelector(selected), layerEmptyEnv)),
        );

      expect(yield* resolvePort({ port: Option.none() })).toBe(50_123);
      expect(yield* resolvePort({ port: Option.none(), host: Option.some("100.64.0.7") })).toBe(
        50_123,
      );
      expect(selected).toEqual([
        [3773, "127.0.0.1"],
        [3773, "100.64.0.7"],
      ]);
      expect(yield* resolvePort({ port: Option.some(8788) })).toBe(8788);
      expect(
        yield* resolvePort({ mode: Option.some("desktop" as const), port: Option.none() }),
      ).toBe(3773);
      expect(selected).toHaveLength(2);
    }),
  );
  it.effect(
    "resolves the traces endpoint through STARTER_OTLP_TRACES_URL before the OTEL variables",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "starter-cli-otel-" });
        const resolveWith = (env: Record<string, string>) =>
          resolveServerConfig(minimalWebFlags(baseDir), Option.none(), {
            startupPresentation: "browser",
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
                NetService.layer,
              ),
            ),
          );

        const starter = yield* resolveWith({
          STARTER_OTLP_TRACES_URL: "http://starter:4318/v1/traces",
          STARTER_OTLP_HEADERS: "x-key=secret",
          OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://otel-traces:4318/custom",
          OTEL_EXPORTER_OTLP_HEADERS: "x-key=otel",
        });
        const otel = yield* resolveWith({
          OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel:4318",
          OTEL_EXPORTER_OTLP_HEADERS: "x-key=otel",
        });
        const traceFile = path.join(baseDir, "elsewhere", "server.trace.ndjson");
        const unset = yield* resolveWith({ STARTER_TRACE_FILE: traceFile });

        expect(starter.otlpTracesUrl).toBe("http://starter:4318/v1/traces");
        expect(starter.otlpTracesExport).toEqual({
          ...DEFAULT_SIGNAL_EXPORT,
          headers: { "x-key": "secret" },
        });
        expect(otel.otlpTracesUrl).toBe("http://otel:4318/v1/traces");
        expect(otel.otlpTracesExport).toEqual({
          ...DEFAULT_SIGNAL_EXPORT,
          protocol: "http/protobuf",
          headers: { "x-key": "otel" },
        });
        expect(unset.otlpTracesUrl).toBeUndefined();
        expect(unset.serverTracePath).toBe(traceFile);
        expect(yield* fs.exists(path.dirname(traceFile))).toBe(true);
      }),
  );
});
