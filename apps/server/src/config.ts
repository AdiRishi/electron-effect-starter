import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as LogLevel from "effect/LogLevel";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { markNoCopyOnWrite } from "./noCopyOnWrite.ts";

export const DEFAULT_PORT = 3773;

export const RuntimeMode = Schema.Literals(["web", "desktop"]);
export type RuntimeMode = typeof RuntimeMode.Type;

export const StartupPresentation = Schema.Literals(["browser", "headless"]);
export type StartupPresentation = typeof StartupPresentation.Type;

export interface ServerDerivedPaths {
  readonly stateDir: string;
  readonly dbPath: string;
  readonly ownerLockPath: string;
  readonly logsDir: string;
  readonly serverLogPath: string;
  readonly environmentIdPath: string;
  readonly serverRuntimeStatePath: string;
  readonly secretsDir: string;
}

export interface ServerConfigShape extends ServerDerivedPaths {
  readonly logLevel: LogLevel.LogLevel;
  readonly mode: RuntimeMode;
  readonly port: number;
  readonly host: string | undefined;
  readonly baseDir: string;
  readonly staticDir: string | undefined;
  readonly devUrl: URL | undefined;
  readonly devAllowedOrigins: ReadonlyArray<string>;
  readonly noBrowser: boolean;
  readonly startupPresentation: StartupPresentation;
  readonly desktopBootstrapToken: string | undefined;
  readonly desktopBootstrapSecret: string | undefined;
  readonly desktopReadinessSecret: string | undefined;
  readonly controlFd: number | undefined;
  readonly logWebSocketEvents: boolean;
}

export class ServerConfig extends Context.Service<ServerConfig, ServerConfigShape>()(
  "@starter/server/config/ServerConfig",
) {}

export const layer = (config: ServerConfigShape) => Layer.succeed(ServerConfig, config);

export const deriveServerPaths = Effect.fn("ServerConfig.deriveServerPaths")(function* (
  stateDir: string,
): Effect.fn.Return<ServerDerivedPaths, never, Path.Path> {
  const { join } = yield* Path.Path;
  const logsDir = join(stateDir, "logs");
  return {
    stateDir,
    dbPath: join(stateDir, "state.sqlite"),
    ownerLockPath: join(stateDir, "server-owner.sqlite"),
    logsDir,
    serverLogPath: join(logsDir, "server.log.ndjson"),
    environmentIdPath: join(stateDir, "environment-id"),
    serverRuntimeStatePath: join(stateDir, "server-runtime.json"),
    secretsDir: join(stateDir, "secrets"),
  };
});

export const ensureServerDirectories = Effect.fn("ServerConfig.ensureServerDirectories")(function* (
  paths: ServerDerivedPaths,
) {
  const fs = yield* FileSystem.FileSystem;

  yield* fs.makeDirectory(paths.stateDir, { recursive: true });
  // Only before the database exists: a No_COW WAL beside an existing copy-on-write database
  // could not be reflinked into one backup folder with it. When unsure, leave the folder as is.
  if (!(yield* fs.exists(paths.dbPath).pipe(Effect.orElseSucceed(() => true)))) {
    yield* Effect.promise(() => markNoCopyOnWrite(paths.stateDir));
  }
  yield* fs.makeDirectory(paths.logsDir, { recursive: true });
  // Logs and the database are written with the process umask; keep them owner-only.
  yield* fs
    .chmod(paths.stateDir, 0o700)
    .pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not restrict state directory permissions.", { cause }),
      ),
    );
});

export const resolveStaticDir = Effect.fn("ServerConfig.resolveStaticDir")(function* () {
  const { join, resolve } = yield* Path.Path;
  const { exists } = yield* FileSystem.FileSystem;
  // The packaged desktop app copies the web build beside the server bundle.
  for (const candidate of [
    resolve(join(import.meta.dirname, "client")),
    resolve(join(import.meta.dirname, "../../web/dist")),
  ]) {
    if (yield* exists(join(candidate, "index.html")).pipe(Effect.orElseSucceed(() => false))) {
      return candidate;
    }
  }
  return undefined;
});

const makeTest = Effect.fn("ServerConfig.makeTest")(function* (
  overrides: Partial<ServerConfigShape> = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const baseDir = overrides.baseDir ?? (yield* fs.makeTempDirectoryScoped({ prefix: "starter-" }));
  const { join } = yield* Path.Path;
  const paths = yield* deriveServerPaths(join(baseDir, "userdata"));
  yield* ensureServerDirectories(paths);
  return ServerConfig.of({
    logLevel: "Error",
    mode: "web",
    port: 0,
    host: "127.0.0.1",
    baseDir,
    ...paths,
    staticDir: undefined,
    devUrl: undefined,
    devAllowedOrigins: [],
    noBrowser: true,
    startupPresentation: "browser",
    desktopBootstrapToken: undefined,
    desktopBootstrapSecret: undefined,
    desktopReadinessSecret: undefined,
    controlFd: undefined,
    logWebSocketEvents: false,
    ...overrides,
  });
});

export const layerTest = (overrides?: Partial<ServerConfigShape>) =>
  Layer.effect(ServerConfig, makeTest(overrides));
