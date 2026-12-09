import { DesktopBackendBootstrap, PortSchema } from "@starter/contracts";
import * as HostProcess from "@starter/shared/HostProcess";
import { isWildcardHost, normalizeHostname } from "@starter/shared/hostClassification";
import * as NetService from "@starter/shared/Net";
import {
  OtlpHeadersFromString,
  OtlpProtocol,
  type SignalExport,
} from "@starter/shared/observability";
import * as OtelEnvironment from "@starter/shared/otelEnvironment";
import { Flag } from "effect/cli";
import * as CliError from "effect/cli/CliError";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type * as LogLevel from "effect/LogLevel";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { readBootstrapEnvelope } from "../bootstrap.ts";
import * as ServerConfig from "../config.ts";
import { isServerOwnershipHeld } from "../serverOwnership.ts";
import { isProcessAlive, readPersistedServerRuntimeState } from "../serverRuntimeState.ts";

const DEFAULT_BASE_DIR_NAME = ".electron-effect-starter";

const modeFlag = Flag.Literals("mode", ServerConfig.RuntimeMode.literals).pipe(
  Flag.withDescription("Runtime mode. A desktop bootstrap envelope selects `desktop`."),
  Flag.optional,
);
const portFlag = Flag.Int("port").pipe(
  Flag.withSchema(PortSchema),
  Flag.withDescription("Port for the HTTP and WebSocket server."),
  Flag.optional,
);
const hostFlag = Flag.String("host").pipe(
  Flag.withDescription("Interface to bind, such as 127.0.0.1 or 0.0.0.0. Defaults to 127.0.0.1."),
  Flag.optional,
);
export const baseDirFlag = Flag.String("base-dir").pipe(
  Flag.withDescription(
    "Data directory; runtime state is stored under userdata (equivalent to STARTER_HOME).",
  ),
  Flag.optional,
);
export const devUrlFlag = Flag.String("dev-url").pipe(
  Flag.withSchema(Schema.URLFromString),
  Flag.withDescription("Vite dev server URL to redirect to (equivalent to VITE_DEV_SERVER_URL)."),
  Flag.optional,
);
const noBrowserFlag = Flag.Boolean("no-browser").pipe(
  Flag.withDescription("Do not open a browser on startup."),
  Flag.optional,
);
const bootstrapFdFlag = Flag.Int("bootstrap-fd").pipe(
  Flag.withDescription("Read the desktop bootstrap envelope from this file descriptor."),
  Flag.optional,
);
const logWebSocketEventsFlag = Flag.Boolean("log-websocket-events").pipe(
  Flag.withDescription("Log HTTP and WebSocket requests (equivalent to STARTER_LOG_WS_EVENTS)."),
  Flag.withAlias("log-ws-events"),
  Flag.optional,
);

export const serverCommandFlags = {
  mode: modeFlag,
  port: portFlag,
  host: hostFlag,
  baseDir: baseDirFlag,
  devUrl: devUrlFlag,
  noBrowser: noBrowserFlag,
  bootstrapFd: bootstrapFdFlag,
  logWebSocketEvents: logWebSocketEventsFlag,
} as const;

export interface CliServerFlags {
  readonly mode: Option.Option<ServerConfig.RuntimeMode>;
  readonly port: Option.Option<number>;
  readonly host: Option.Option<string>;
  readonly baseDir: Option.Option<string>;
  readonly devUrl: Option.Option<URL>;
  readonly noBrowser: Option.Option<boolean>;
  readonly bootstrapFd: Option.Option<number>;
  readonly logWebSocketEvents: Option.Option<boolean>;
}

const optional = <A>(config: Config.Config<A>) =>
  config.pipe(Config.option, Config.map(Option.getOrUndefined));

const EnvServerConfig = Config.all({
  logLevel: Config.LogLevel("STARTER_LOG_LEVEL").pipe(Config.withDefault("Info")),
  traceMinLevel: Config.LogLevel("STARTER_TRACE_MIN_LEVEL").pipe(Config.withDefault("Info")),
  traceTimingEnabled: Config.Boolean("STARTER_TRACE_TIMING_ENABLED").pipe(Config.withDefault(true)),
  traceFile: optional(Config.String("STARTER_TRACE_FILE")),
  traceMaxBytes: Config.Int("STARTER_TRACE_MAX_BYTES").pipe(Config.withDefault(10 * 1024 * 1024)),
  traceMaxFiles: Config.Int("STARTER_TRACE_MAX_FILES").pipe(Config.withDefault(10)),
  traceBatchWindowMs: Config.Int("STARTER_TRACE_BATCH_WINDOW_MS").pipe(Config.withDefault(1_000)),
  otlpTracesUrl: optional(Config.String("STARTER_OTLP_TRACES_URL")),
  otlpExportIntervalMs: Config.Int("STARTER_OTLP_EXPORT_INTERVAL_MS").pipe(
    Config.withDefault(10_000),
  ),
  otlpHeaders: optional(Config.schema(OtlpHeadersFromString, "STARTER_OTLP_HEADERS")),
  otlpProtocol: Config.schema(OtlpProtocol, "STARTER_OTLP_PROTOCOL").pipe(
    Config.withDefault("http/json"),
  ),
  mode: optional(Config.schema(ServerConfig.RuntimeMode, "STARTER_MODE")),
  port: optional(Config.Port("STARTER_PORT")),
  host: optional(Config.String("STARTER_HOST")),
  home: optional(Config.String("STARTER_HOME")),
  devUrl: optional(Config.URL("VITE_DEV_SERVER_URL")),
  devAllowedOrigins: Config.String("STARTER_DEV_ALLOWED_ORIGINS").pipe(
    Config.withDefault(""),
    Config.map((value) =>
      value
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0),
    ),
  ),
  noBrowser: optional(Config.Boolean("STARTER_NO_BROWSER")),
  bootstrapFd: optional(Config.Int("STARTER_BOOTSTRAP_FD")),
  logWebSocketEvents: optional(Config.Boolean("STARTER_LOG_WS_EVENTS")),
});

const firstOf = <A>(...values: ReadonlyArray<A | undefined>): A | undefined =>
  values.find((value) => value !== undefined);

const normalizeBindHost = (host: string): string =>
  isWildcardHost(host)
    ? normalizeHostname(host)
    : normalizeHostname(host) === "localhost"
      ? "127.0.0.1"
      : host;

/**
 * The data directory comes from `--base-dir`, then `STARTER_HOME`, then `~/.electron-effect-starter`.
 * Dev servers default to their own state directory so they never share a database with an
 * installed build.
 */
export const resolveStateLocation = Effect.fn("cli.config.resolveStateLocation")(function* (
  flags: Pick<CliServerFlags, "baseDir" | "devUrl">,
) {
  const env = yield* EnvServerConfig;
  const path = yield* Path.Path;
  const devUrl = firstOf(Option.getOrUndefined(flags.devUrl), env.devUrl);
  const explicit = firstOf(Option.getOrUndefined(flags.baseDir), env.home)?.trim();
  const baseDir = path.resolve(
    explicit || path.join(yield* HostProcess.HomeDirectory, DEFAULT_BASE_DIR_NAME),
  );
  const stateDir = path.join(baseDir, devUrl !== undefined && !explicit ? "dev" : "userdata");
  return { stateDir, devUrl };
});

const shellWord = (value: string) =>
  /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'"'"'`)}'`;

/** PowerShell also treats typographic quotes as delimiters; escape them and suppress expansion. */
const powershellWord = (value: string) =>
  `"${value
    .replaceAll("`", "``")
    .replaceAll("$", "`$")
    .replace(/["\u201C\u201D\u201E]/g, "$&$&")}"`;

const hostShellWord = (platform: NodeJS.Platform, value: string) =>
  platform === "win32" ? powershellWord(value) : shellWord(value);

/** No package declares a `starter` bin, so the command runs the entry script this server ran. */
const resolvePairCommand = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const runtime = hostShellWord(platform, yield* HostProcess.ExecutablePath);
  const entry = hostShellWord(platform, (yield* HostProcess.Arguments)[1] ?? "");
  // PowerShell runs a quoted path only through the call operator.
  return `${platform === "win32" ? `& ${runtime}` : runtime} ${entry} pair`;
});

const rejectRunningServer = Effect.fn("cli.config.rejectRunningServer")(function* (
  paths: ServerConfig.ServerDerivedPaths,
) {
  const runtime = yield* readPersistedServerRuntimeState(paths.serverRuntimeStatePath);
  if (
    Option.isSome(runtime) &&
    runtime.value.pid !== process.pid &&
    isProcessAlive(runtime.value.pid) &&
    isServerOwnershipHeld(paths.stateDir)
  ) {
    return yield* new CliError.UserError({
      cause: `A server is already running for ${paths.stateDir} (pid ${runtime.value.pid}, ${runtime.value.origin}). Run \`${yield* resolvePairCommand}\` and open the pairing URL it prints, or stop that server first.`,
    });
  }
});

export const resolveServerConfig = Effect.fn("cli.config.resolveServerConfig")(function* (
  flags: CliServerFlags,
  cliLogLevel: Option.Option<LogLevel.LogLevel>,
  options: { readonly startupPresentation: ServerConfig.StartupPresentation },
) {
  const env = yield* EnvServerConfig;
  const bootstrapFd = firstOf(Option.getOrUndefined(flags.bootstrapFd), env.bootstrapFd);
  const bootstrap =
    bootstrapFd === undefined
      ? undefined
      : Option.getOrUndefined(yield* readBootstrapEnvelope(DesktopBackendBootstrap, bootstrapFd));

  const mode =
    firstOf(Option.getOrUndefined(flags.mode), env.mode) ??
    (bootstrap === undefined ? "web" : "desktop");
  const { stateDir, devUrl } =
    bootstrap === undefined
      ? yield* resolveStateLocation(flags)
      : {
          stateDir: bootstrap.stateDir,
          devUrl: bootstrap.devUrl === undefined ? undefined : new URL(bootstrap.devUrl),
        };
  const paths = yield* ServerConfig.deriveServerPaths(stateDir);

  if (mode === "web") yield* rejectRunningServer(paths);
  yield* ServerConfig.ensureServerDirectories(paths);
  const serverTracePath = env.traceFile ?? paths.serverTracePath;
  const path = yield* Path.Path;
  yield* FileSystem.FileSystem.use((fs) =>
    fs.makeDirectory(path.dirname(serverTracePath), { recursive: true }),
  );

  const host = normalizeBindHost(
    firstOf(Option.getOrUndefined(flags.host), env.host, bootstrap?.host) ?? "127.0.0.1",
  );
  const requestedPort = firstOf(Option.getOrUndefined(flags.port), env.port, bootstrap?.port);
  const port =
    requestedPort ??
    (mode === "desktop"
      ? ServerConfig.DEFAULT_PORT
      : yield* NetService.NetService.use((net) =>
          net.findAvailablePort(ServerConfig.DEFAULT_PORT, host),
        ));

  const startupPresentation = options.startupPresentation;
  const noBrowser =
    startupPresentation === "headless" ||
    (firstOf(Option.getOrUndefined(flags.noBrowser), env.noBrowser) ?? mode === "desktop");

  const otel = yield* OtelEnvironment.load;
  const signalExport: SignalExport = {
    protocol: env.otlpProtocol,
    headers: env.otlpHeaders,
    exportIntervalMs: env.otlpExportIntervalMs,
  };
  const traces = OtelEnvironment.resolveTracesEndpoint(otel, {
    url: env.otlpTracesUrl,
    export: signalExport,
  });

  return ServerConfig.ServerConfig.of({
    logLevel: Option.getOrElse(cliLogLevel, () => env.logLevel),
    traceMinLevel: env.traceMinLevel,
    traceTimingEnabled: env.traceTimingEnabled,
    traceBatchWindowMs: env.traceBatchWindowMs,
    traceMaxBytes: env.traceMaxBytes,
    traceMaxFiles: env.traceMaxFiles,
    otlpTracesUrl: traces?.url,
    otlpTracesExport: traces?.export ?? signalExport,
    otelEnvironment: otel,
    mode,
    port,
    host,
    ...paths,
    serverTracePath,
    staticDir: devUrl === undefined ? yield* ServerConfig.resolveStaticDir() : undefined,
    devUrl,
    devAllowedOrigins: env.devAllowedOrigins,
    noBrowser,
    startupPresentation,
    desktopBootstrapSecret: bootstrap?.desktopBootstrapSecret,
    desktopReadinessSecret: bootstrap?.desktopReadinessSecret,
    controlFd: bootstrap?.controlFd,
    logWebSocketEvents:
      firstOf(Option.getOrUndefined(flags.logWebSocketEvents), env.logWebSocketEvents) ??
      devUrl !== undefined,
  });
});
