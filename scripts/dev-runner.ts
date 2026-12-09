#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { resolveGitWorktreePath, resolveWorktreeDevHome } from "@starter/shared/devHome";
import * as HostProcess from "@starter/shared/HostProcess";
import * as NetService from "@starter/shared/Net";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess } from "effect/process";

import { resolvePnpmCommand } from "./lib/pnpm-command.ts";

export const BASE_SERVER_PORT = 13773;
export const BASE_WEB_PORT = 5733;
const MAX_HASH_OFFSET = 3000;
const MAX_PORT = 65535;
// Vite binds this numeric loopback. Announcing `localhost` could send the browser to another
// account's listener on the other address family.
const DEV_WEB_LOOPBACK_HOST = "127.0.0.1";
const DEFAULT_HOME_DIRECTORY_NAME = ".electron-effect-starter";
// Browsers refuse these ports before connecting, even though other clients accept them.
// https://fetch.spec.whatwg.org/#port-blocking
const FETCH_BAD_PORTS = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
  6669, 6679, 6697, 10080,
]);
// Dev servers bind loopback, so a port counts as free only when both families can bind it.
const DEV_PORT_PROBE_HOSTS = ["127.0.0.1", "::1"] as const;

const MODE_ARGS = {
  dev: ["--parallel", "--filter=@starter/server", "--filter=@starter/web", "run", "dev"],
  "dev:server": ["--filter=@starter/server", "run", "dev"],
  "dev:web": ["--filter=@starter/web", "run", "dev"],
  // The desktop dev script starts Electron, and Electron starts the server on STARTER_PORT.
  "dev:desktop": ["--parallel", "--filter=@starter/web", "--filter=@starter/desktop", "run", "dev"],
} as const satisfies Record<string, ReadonlyArray<string>>;

export type DevMode = keyof typeof MODE_ARGS;
const DevModeSchema = Schema.Literals(["dev", "dev:server", "dev:web", "dev:desktop"]);
const DEV_MODES = DevModeSchema.literals;

type PortRole = "server" | "web";
export type PortAvailabilityCheck<R = never> = (
  port: number,
  role: PortRole,
) => Effect.Effect<boolean, NetService.NetListenError, R>;

export class DevRunnerConfigurationError extends Schema.TaggedError<
  DevRunnerConfigurationError,
  { readonly brand: unique symbol }
>()("DevRunnerConfigurationError", {
  configKeys: Schema.Array(Schema.String),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to read dev-runner configuration: ${this.configKeys.join(", ")}.`;
  }
}

export class DevRunnerInvalidPortOffsetError extends Schema.TaggedError<
  DevRunnerInvalidPortOffsetError,
  { readonly brand: unique symbol }
>()("DevRunnerInvalidPortOffsetError", { portOffset: Schema.Number }) {
  override get message(): string {
    return `STARTER_PORT_OFFSET must be at least 0; received ${this.portOffset}.`;
  }
}

export class DevRunnerPortExhaustedError extends Schema.TaggedError<
  DevRunnerPortExhaustedError,
  { readonly brand: unique symbol }
>()("DevRunnerPortExhaustedError", {
  startOffset: Schema.Number,
  requireServerPort: Schema.Boolean,
  requireWebPort: Schema.Boolean,
}) {
  override get message(): string {
    return `No free dev ports from offset ${this.startOffset} up to port ${MAX_PORT}.`;
  }
}

export class DevRunnerHostNotProxiableError extends Schema.TaggedError<
  DevRunnerHostNotProxiableError,
  { readonly brand: unique symbol }
>()("DevRunnerHostNotProxiableError", { host: Schema.String }) {
  override get message(): string {
    return `--host ${this.host} cannot be combined with dev: Vite proxies the server over loopback, and a server bound only to ${this.host} leaves loopback unanswered. Use a wildcard (0.0.0.0 or ::) to serve that interface and loopback together.`;
  }
}

export class DevRunnerProcessError extends Schema.TaggedError<
  DevRunnerProcessError,
  { readonly brand: unique symbol }
>()("DevRunnerProcessError", {
  operation: Schema.Literals(["spawn", "wait-for-exit"]),
  mode: DevModeSchema,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Dev-runner could not ${this.operation} pnpm in mode "${this.mode}".`;
  }
}

export class DevRunnerProcessExitError extends Schema.TaggedError<
  DevRunnerProcessExitError,
  { readonly brand: unique symbol }
>()("DevRunnerProcessExitError", {
  mode: DevModeSchema,
  exitCode: Schema.Number,
}) {
  override get message(): string {
    return `pnpm exited with code ${this.exitCode} in mode "${this.mode}".`;
  }
}

/** Only loopback and wildcard binds keep the loopback proxy target reachable. */
function isProxiableBindHost(host: string): boolean {
  return ["", "localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0", "::", "[::]"].includes(
    host.trim(),
  );
}

export function isBrowserAllowedPort(port: number): boolean {
  return !FETCH_BAD_PORTS.has(port);
}

const hashOffset = (seed: string) => ((Hash.string(seed) >>> 0) % MAX_HASH_OFFSET) + 1;

export function resolveOffset(input: {
  readonly portOffset: number | undefined;
  readonly devInstance: string | undefined;
  readonly worktreePath: string | undefined;
}): Effect.Effect<
  { readonly offset: number; readonly source: string },
  DevRunnerInvalidPortOffsetError
> {
  if (input.portOffset !== undefined) {
    if (input.portOffset < 0) {
      return Effect.fail(new DevRunnerInvalidPortOffsetError({ portOffset: input.portOffset }));
    }
    return Effect.succeed({
      offset: input.portOffset,
      source: `STARTER_PORT_OFFSET=${input.portOffset}`,
    });
  }

  const seed = input.devInstance?.trim();
  if (seed) {
    return Effect.succeed(
      /^\d+$/u.test(seed)
        ? { offset: Number(seed), source: `numeric STARTER_DEV_INSTANCE=${seed}` }
        : { offset: hashOffset(seed), source: `hashed STARTER_DEV_INSTANCE=${seed}` },
    );
  }

  const worktreePath = input.worktreePath?.trim();
  if (worktreePath) {
    return Effect.succeed({ offset: hashOffset(worktreePath), source: `worktree ${worktreePath}` });
  }

  return Effect.succeed({ offset: 0, source: "default ports" });
}

const resolveHomeDirectory = Effect.fn("dev-runner.resolveHomeDirectory")(function* (
  configured: string,
) {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  if (configured === "~") return home;
  if (configured.startsWith("~/") || configured.startsWith("~\\")) {
    return path.join(home, configured.slice(2));
  }
  return path.resolve(configured);
});

export interface CreateDevRunnerEnvInput {
  readonly mode: DevMode;
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly serverOffset: number;
  readonly webOffset: number;
  readonly homeDir: string | undefined;
  readonly browser: boolean;
  readonly host: string | undefined;
  readonly port: number | undefined;
}

export const createDevRunnerEnv = Effect.fn("dev-runner.createDevRunnerEnv")(function* (
  input: CreateDevRunnerEnvInput,
) {
  const path = yield* Path.Path;
  const serverPort = input.port ?? BASE_SERVER_PORT + input.serverOffset;
  const webPort = BASE_WEB_PORT + input.webOffset;
  const runsServerDirectly = input.mode === "dev" || input.mode === "dev:server";

  const output: NodeJS.ProcessEnv = {
    ...input.baseEnv,
    PORT: String(webPort),
    STARTER_PORT: String(serverPort),
    // Set in every mode so an inherited value cannot move Vite off the announced URL.
    STARTER_DEV_WEB_HOST: DEV_WEB_LOOPBACK_HOST,
    VITE_DEV_SERVER_URL: `http://${DEV_WEB_LOOPBACK_HOST}:${webPort}`,
  };

  // The server stores an explicit home's state in userdata, which for the default home is the
  // live install. Left implicit, dev state goes to <default home>/dev instead.
  const configuredHome = input.homeDir?.trim();
  const resolvedHome =
    configuredHome === undefined || configuredHome === ""
      ? undefined
      : yield* resolveHomeDirectory(configuredHome);
  const liveHome = path.join(yield* HostProcess.HomeDirectory, DEFAULT_HOME_DIRECTORY_NAME);
  if (resolvedHome !== undefined && path.resolve(resolvedHome) !== liveHome) {
    output.STARTER_HOME = resolvedHome;
  } else {
    delete output.STARTER_HOME;
  }

  // Browser dev is single-origin: Vite proxies the API and WebSocket, so the client resolves its
  // backend from window.location.origin.
  if (input.mode === "dev" || input.mode === "dev:web") {
    output.STARTER_SINGLE_ORIGIN_DEV = "1";
  } else {
    delete output.STARTER_SINGLE_ORIGIN_DEV;
  }

  if (runsServerDirectly) {
    output.STARTER_MODE = "web";
    output.STARTER_NO_BROWSER = input.browser ? "0" : "1";
    if (input.host === undefined) {
      delete output.STARTER_HOST;
    } else {
      output.STARTER_HOST = input.host;
    }
  } else {
    delete output.STARTER_MODE;
    delete output.STARTER_NO_BROWSER;
    delete output.STARTER_HOST;
  }

  return output;
});

export const checkPortAvailabilityOnHosts = Effect.fn("dev-runner.checkPortAvailabilityOnHosts")(
  function* <E, R>(
    port: number,
    hosts: ReadonlyArray<string>,
    canListenOnHost: (port: number, host: string) => Effect.Effect<boolean, E, R>,
  ): Effect.fn.Return<boolean, E, R> {
    for (const host of hosts) {
      if (!(yield* canListenOnHost(port, host))) return false;
    }
    return true;
  },
);

// Windows reserves port ranges for Hyper-V, WSL and Docker. Binding one fails with EACCES even
// though the host can bind, so treat that port as taken instead of failing.
const probePortSkippingReserved = (
  net: NetService.NetServiceShape,
  port: number,
  host: string,
): Effect.Effect<boolean, NetService.NetListenError> =>
  net.probeListenOnHost(port, host).pipe(
    Effect.catchTags({
      NetListenError: (error) =>
        error.code === "EACCES" || error.code === "EPERM"
          ? net.probeListenOnHost(0, host).pipe(
              Effect.as(false),
              Effect.mapError(() => error),
            )
          : Effect.fail(error),
    }),
  );

const makeDefaultPortAvailabilityCheck =
  (configuredHost: string | undefined): PortAvailabilityCheck<NetService.NetService> =>
  (port, role) =>
    Effect.gen(function* () {
      const net = yield* NetService.NetService;
      const host = configuredHost?.trim();
      const hosts =
        role === "server" && host && !DEV_PORT_PROBE_HOSTS.some((probe) => probe === host)
          ? [...DEV_PORT_PROBE_HOSTS, host]
          : DEV_PORT_PROBE_HOSTS;
      return yield* checkPortAvailabilityOnHosts(port, hosts, (candidate, probeHost) =>
        probePortSkippingReserved(net, candidate, probeHost),
      );
    });

const findFirstAvailableOffset = Effect.fn("dev-runner.findFirstAvailableOffset")(function* <R>(
  input: {
    readonly startOffset: number;
    readonly requireServerPort: boolean;
    readonly requireWebPort: boolean;
  },
  checkPort: PortAvailabilityCheck<R>,
): Effect.fn.Return<number, DevRunnerPortExhaustedError | NetService.NetListenError, R> {
  for (let candidate = input.startOffset; ; candidate += 1) {
    const serverPort = BASE_SERVER_PORT + candidate;
    const webPort = BASE_WEB_PORT + candidate;
    if (
      (input.requireServerPort && serverPort > MAX_PORT) ||
      (input.requireWebPort && webPort > MAX_PORT)
    ) {
      break;
    }
    if (input.requireWebPort && !isBrowserAllowedPort(webPort)) continue;

    const checks: Array<Effect.Effect<boolean, NetService.NetListenError, R>> = [];
    if (input.requireServerPort) checks.push(checkPort(serverPort, "server"));
    if (input.requireWebPort) checks.push(checkPort(webPort, "web"));
    if ((yield* Effect.all(checks)).every(Boolean)) return candidate;
  }

  return yield* new DevRunnerPortExhaustedError(input);
});

export const resolveModePortOffsets = Effect.fn("dev-runner.resolveModePortOffsets")(function* <R>(
  input: {
    readonly mode: DevMode;
    readonly startOffset: number;
    readonly hasExplicitServerPort: boolean;
  },
  checkPort: PortAvailabilityCheck<R>,
): Effect.fn.Return<
  { readonly serverOffset: number; readonly webOffset: number },
  DevRunnerPortExhaustedError | NetService.NetListenError,
  R
> {
  const { mode, startOffset, hasExplicitServerPort } = input;

  if (mode === "dev:web") {
    const webOffset = yield* findFirstAvailableOffset(
      { startOffset, requireServerPort: false, requireWebPort: true },
      checkPort,
    );
    return { serverOffset: startOffset, webOffset };
  }

  if (mode === "dev:server") {
    if (hasExplicitServerPort) return { serverOffset: startOffset, webOffset: startOffset };
    const serverOffset = yield* findFirstAvailableOffset(
      { startOffset, requireServerPort: true, requireWebPort: false },
      checkPort,
    );
    return { serverOffset, webOffset: serverOffset };
  }

  const sharedOffset = yield* findFirstAvailableOffset(
    { startOffset, requireServerPort: !hasExplicitServerPort, requireWebPort: true },
    checkPort,
  );
  return { serverOffset: sharedOffset, webOffset: sharedOffset };
});

export interface DevRunnerInput {
  readonly mode: DevMode;
  readonly homeDir: string | undefined;
  readonly browser: boolean;
  readonly host: string | undefined;
  readonly port: number | undefined;
  readonly dryRun: boolean;
  readonly runArgs: ReadonlyArray<string>;
}

const OffsetConfig = Config.all({
  portOffset: Config.Int("STARTER_PORT_OFFSET").pipe(Config.option),
  devInstance: Config.String("STARTER_DEV_INSTANCE").pipe(Config.option),
});

export const runDevRunner = Effect.fn("dev-runner.run")(function* (input: DevRunnerInput) {
  const { portOffset, devInstance } = yield* OffsetConfig.pipe(
    Effect.mapError(
      (cause) =>
        new DevRunnerConfigurationError({
          configKeys: ["STARTER_PORT_OFFSET", "STARTER_DEV_INSTANCE"],
          cause,
        }),
    ),
  );

  if (input.mode === "dev" && input.host !== undefined && !isProxiableBindHost(input.host)) {
    return yield* new DevRunnerHostNotProxiableError({ host: input.host });
  }

  const cwd = yield* HostProcess.WorkingDirectory;
  const { offset, source } = yield* resolveOffset({
    portOffset: Option.getOrUndefined(portOffset),
    devInstance: Option.getOrUndefined(devInstance),
    worktreePath: yield* resolveGitWorktreePath(cwd),
  });

  const { serverOffset, webOffset } = yield* resolveModePortOffsets(
    { mode: input.mode, startOffset: offset, hasExplicitServerPort: input.port !== undefined },
    makeDefaultPortAvailabilityCheck(input.host),
  );

  const hostEnvironment = yield* HostProcess.Environment;
  // A worktree's own .data outranks an ambient STARTER_HOME, which could name the live install.
  const homeDir =
    (input.homeDir?.trim() || undefined) ??
    (yield* resolveWorktreeDevHome(cwd)) ??
    (hostEnvironment.STARTER_HOME?.trim() || undefined);
  const env = yield* createDevRunnerEnv({
    mode: input.mode,
    baseEnv: hostEnvironment,
    serverOffset,
    webOffset,
    homeDir,
    browser: input.browser,
    host: input.host,
    port: input.port,
  });

  const shifted =
    serverOffset !== offset || webOffset !== offset
      ? ` selectedOffset(server=${serverOffset},web=${webOffset})`
      : "";
  yield* Effect.logInfo(
    `[dev-runner] mode=${input.mode} source=${source}${shifted} serverPort=${String(env.STARTER_PORT)} webPort=${String(env.PORT)} home=${env.STARTER_HOME ?? "default"}`,
  );

  if (input.dryRun) return;

  const pnpm = yield* resolvePnpmCommand([...MODE_ARGS[input.mode], ...input.runArgs], env);
  const child = yield* ChildProcess.make(pnpm.command, pnpm.args, {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    env,
    extendEnv: false,
    shell: pnpm.shell,
    // A process group of its own lets teardown signal pnpm, Vite, the server and Electron
    // together; pnpm does not forward SIGTERM. Windows tears the tree down with taskkill instead.
    detached: (yield* HostProcess.Platform) !== "win32",
    forceKillAfter: "1500 millis",
  }).pipe(
    Effect.mapError(
      (cause) => new DevRunnerProcessError({ operation: "spawn", mode: input.mode, cause }),
    ),
  );

  const exitCode = yield* child.exitCode.pipe(
    Effect.mapError(
      (cause) => new DevRunnerProcessError({ operation: "wait-for-exit", mode: input.mode, cause }),
    ),
  );
  if (exitCode !== 0) {
    return yield* new DevRunnerProcessExitError({ mode: input.mode, exitCode });
  }
});

const devRunnerCli = Command.make("dev-runner", {
  mode: Argument.Literals("mode", DEV_MODES).pipe(
    Argument.withDescription("Development mode to run."),
  ),
  homeDir: Flag.String("home-dir").pipe(
    Flag.withDescription(
      "Data directory for the server (equivalent to STARTER_HOME). Inside a git worktree this defaults to the worktree's .data directory.",
    ),
    Flag.optional,
    Flag.map(Option.getOrUndefined),
  ),
  browser: Flag.Boolean("browser").pipe(
    Flag.withDescription("Open a browser when the server starts. Pass --no-browser to skip it."),
    Flag.withDefault(true),
  ),
  host: Flag.String("host").pipe(
    Flag.withDescription("Interface the server binds (forwards to STARTER_HOST)."),
    Flag.optional,
    Flag.map(Option.getOrUndefined),
  ),
  port: Flag.Int("port").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_PORT }))),
    Flag.withDescription("Server port (forwards to STARTER_PORT)."),
    Flag.optional,
    Flag.map(Option.getOrUndefined),
  ),
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("Resolve and print the mode, ports and home without starting anything."),
    Flag.withDefault(false),
  ),
  runArgs: Argument.String("run-arg").pipe(
    Argument.withDescription("Extra arguments for the package dev scripts (pass after `--`)."),
    Argument.variadic(),
  ),
}).pipe(
  Command.withDescription("Run the monorepo in a development mode with deterministic ports."),
  Command.withHandler(runDevRunner),
);

if (import.meta.main) {
  // runMain interrupts, and so tears down the child process group, only on SIGINT and SIGTERM.
  // A closed terminal sends SIGHUP.
  process.on("SIGHUP", () => process.kill(process.pid, "SIGTERM"));
  Command.run(devRunnerCli, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(Logger.layer([Logger.consolePretty()]), NodeServices.layer, NetService.layer),
    ),
    NodeRuntime.runMain,
  );
}
