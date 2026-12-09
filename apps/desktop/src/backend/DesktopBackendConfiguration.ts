import type { DesktopBackendBootstrap } from "@starter/contracts";
import { currentDesktopBootstrapToken } from "@starter/shared/desktopBootstrapToken";
import {
  DESKTOP_READINESS_CHALLENGE_PARAM,
  DESKTOP_READINESS_PROOF_PATH,
  isValidDesktopReadinessProof,
} from "@starter/shared/desktopReadinessProof";
import * as HostProcess from "@starter/shared/HostProcess";
import * as NetService from "@starter/shared/Net";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import type * as DesktopBackendManager from "./DesktopBackendManager.ts";

export const BACKEND_TERMINATE_GRACE = Duration.seconds(5);
// Allow SIGKILL and the spawner exit wait after the SIGTERM grace so quit cannot
// orphan a backend whose shutdown hangs.
export const BACKEND_QUIT_STOP_TIMEOUT = Duration.sum(BACKEND_TERMINATE_GRACE, Duration.seconds(2));

export const DEFAULT_DESKTOP_BACKEND_PORT = 3773;
const MAX_TCP_PORT = 65_535;
const DESKTOP_BACKEND_PORT_PROBE_HOSTS = ["127.0.0.1", "0.0.0.0", "::"] as const;
const DESKTOP_BACKEND_BIND_HOST = "127.0.0.1";
const DESKTOP_BACKEND_CONTROL_FD = 4;
const DESKTOP_ENV_PREFIX = "STARTER_";

export class DesktopBackendPortUnavailableError extends Schema.TaggedError<
  DesktopBackendPortUnavailableError,
  { readonly brand: unique symbol }
>()("DesktopBackendPortUnavailableError", {
  startPort: Schema.Int,
  maxPort: Schema.Int,
  hosts: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return `No desktop backend port is available on hosts ${this.hosts.join(", ")} between ${this.startPort} and ${this.maxPort}.`;
  }
}

export class DesktopDevelopmentBackendPortRequiredError extends Schema.TaggedError<
  DesktopDevelopmentBackendPortRequiredError,
  { readonly brand: unique symbol }
>()("DesktopDevelopmentBackendPortRequiredError", {}) {
  override get message(): string {
    return "STARTER_PORT is required in desktop development so the Vite proxy can reach the server.";
  }
}

export const DesktopBackendPortError = Schema.Union([
  DesktopBackendPortUnavailableError,
  DesktopDevelopmentBackendPortRequiredError,
]);
export type DesktopBackendPortError = typeof DesktopBackendPortError.Type;

export interface DesktopBackendPortSelection {
  readonly port: number;
  readonly selectedByScan: boolean;
}

export class DesktopBackendConfiguration extends Context.Service<
  DesktopBackendConfiguration,
  {
    /** Resolved once per desktop run; later restarts reuse the same port. */
    readonly port: Effect.Effect<DesktopBackendPortSelection, DesktopBackendPortError>;
    readonly resolve: Effect.Effect<
      DesktopBackendManager.DesktopBackendStartConfig,
      DesktopBackendPortError
    >;
    readonly currentBootstrapToken: Effect.Effect<string>;
  }
>()("@starter/desktop/backend/DesktopBackendConfiguration") {}

/** Blanks every inherited `STARTER_*` variable so the desktop's settings cannot leak into the server. */
export const backendChildEnv = (
  inherited: NodeJS.ProcessEnv,
): Record<string, string | undefined> => ({
  ...Object.fromEntries(
    Object.keys(inherited)
      .filter((name) => name.startsWith(DESKTOP_ENV_PREFIX))
      .map((name) => [name, undefined]),
  ),
  ELECTRON_RUN_AS_NODE: "1",
});

const scanForBackendPort = Effect.fn("DesktopBackendConfiguration.scanForBackendPort")(
  function* () {
    const net = yield* NetService.NetService;
    for (let port = DEFAULT_DESKTOP_BACKEND_PORT; port <= MAX_TCP_PORT; port += 1) {
      let availableOnEveryHost = true;
      for (const host of DESKTOP_BACKEND_PORT_PROBE_HOSTS) {
        if (!(yield* net.canListenOnHost(port, host))) {
          availableOnEveryHost = false;
          break;
        }
      }
      if (availableOnEveryHost) {
        return port;
      }
    }
    return yield* new DesktopBackendPortUnavailableError({
      startPort: DEFAULT_DESKTOP_BACKEND_PORT,
      maxPort: MAX_TCP_PORT,
      hosts: DESKTOP_BACKEND_PORT_PROBE_HOSTS,
    });
  },
);

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const net = yield* NetService.NetService;
  const mac = yield* Mac.Mac;
  const random = yield* SecureRandom.SecureRandom;
  const executablePath = yield* HostProcess.ExecutablePath;
  const inheritedEnv = yield* HostProcess.Environment;
  const bootstrapSecret = Hex.encode(yield* random.randomBytes(32));

  const port = yield* Effect.cached(
    Effect.gen(function* () {
      if (Option.isSome(environment.configuredBackendPort)) {
        return { port: environment.configuredBackendPort.value, selectedByScan: false };
      }
      if (environment.isDevelopment) {
        return yield* new DesktopDevelopmentBackendPortRequiredError();
      }
      const scanned = yield* scanForBackendPort().pipe(
        Effect.provideService(NetService.NetService, net),
      );
      return { port: scanned, selectedByScan: true };
    }),
  );

  const currentBootstrapToken = Clock.currentTimeMillis.pipe(
    Effect.flatMap((nowMs) => currentDesktopBootstrapToken(bootstrapSecret, nowMs)),
    Effect.provideService(Mac.Mac, mac),
  );

  const resolve = Effect.gen(function* () {
    const { port: backendPort } = yield* port;
    // A secret per launch: only the backend started with it can pass that launch's probe.
    const readinessSecret = Hex.encode(yield* random.randomBytes(32));
    const readinessProbe = Effect.gen(function* () {
      const challenge = Hex.encode(yield* random.randomBytes(16));
      return {
        path: `${DESKTOP_READINESS_PROOF_PATH}?${DESKTOP_READINESS_CHALLENGE_PARAM}=${challenge}`,
        accept: (body: string) =>
          isValidDesktopReadinessProof(readinessSecret, challenge, body).pipe(
            Effect.provideService(Mac.Mac, mac),
          ),
      };
    });
    const bootstrap: DesktopBackendBootstrap = {
      port: backendPort,
      host: DESKTOP_BACKEND_BIND_HOST,
      desktopBootstrapToken: yield* currentBootstrapToken,
      desktopBootstrapSecret: bootstrapSecret,
      desktopReadinessSecret: readinessSecret,
      controlFd: DESKTOP_BACKEND_CONTROL_FD,
      stateDir: environment.stateDir,
      ...Option.match(environment.devServerUrl, {
        onNone: () => ({}),
        onSome: (devUrl) => ({ devUrl: devUrl.href }),
      }),
    };
    return {
      executablePath,
      // Packaged builds have a separate cache; --require keeps its settings out of server subprocesses.
      args: [
        ...(environment.isPackaged ? ["--require", environment.compileCachePath] : []),
        environment.backendEntryPath,
        "--bootstrap-fd",
        "3",
      ],
      entryPath: environment.backendEntryPath,
      cwd: environment.backendCwd,
      env: backendChildEnv(inheritedEnv),
      httpBaseUrl: new URL(`http://${DESKTOP_BACKEND_BIND_HOST}:${backendPort}`),
      bootstrap,
      readinessProbe,
    } satisfies DesktopBackendManager.DesktopBackendStartConfig;
  }).pipe(Effect.withSpan("DesktopBackendConfiguration.resolve"));

  return DesktopBackendConfiguration.of({ port, resolve, currentBootstrapToken });
});

export const layer = Layer.effect(DesktopBackendConfiguration, make);
