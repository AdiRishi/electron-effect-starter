import * as HostProcess from "@starter/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import { flushCompileCache } from "./compileCache.ts";
import * as ServerConfig from "./config.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import { headlessServeOutput, resolveListeningOrigin } from "./startupAccess.ts";

export class ServerRuntimeStartupError extends Schema.TaggedError<ServerRuntimeStartupError>()(
  "ServerRuntimeStartupError",
  {
    mode: ServerConfig.RuntimeMode,
    host: Schema.NullOr(Schema.String),
    port: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Server runtime startup failed before readiness.";
  }
}

export class ServerRuntimeStartup extends Context.Service<
  ServerRuntimeStartup,
  {
    readonly awaitReady: Effect.Effect<void, ServerRuntimeStartupError>;
    readonly markServing: Effect.Effect<void>;
  }
>()("@starter/server/serverRuntimeStartup") {}

export interface StartupOptions {
  /** Starts the work parked behind `ServerActivation`. */
  readonly activate?: Effect.Effect<void>;
  readonly abort?: (error: ServerRuntimeStartupError) => Effect.Effect<void>;
}

/** Prints the one-time pairing URL to stdout only; logger records reach the log file. */
const announceStartupPairingUrl = (pairingUrl: string) =>
  Effect.logInfo("Authentication required. Open the app using the pairing URL.").pipe(
    Effect.andThen(Console.log(`  pairingUrl: ${pairingUrl}`)),
  );

const browserOpener = (platform: NodeJS.Platform): string =>
  platform === "darwin" ? "open" : platform === "win32" ? "explorer.exe" : "xdg-open";

const openBrowser = Effect.fn("serverRuntimeStartup.openBrowser")(function* (target: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  yield* spawner
    .exitCode(
      ChildProcess.make(browserOpener(platform), [target], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      }),
    )
    .pipe(
      Effect.catch(() =>
        Effect.logInfo("browser auto-open unavailable", {
          hint: "Open the pairing URL above in your browser.",
        }),
      ),
    );
});

/**
 * Web mode prints the one-time pairing URL; the browser opens on the bare origin because another
 * OS account can read the opener's command line.
 */
const presentStartup = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  if (config.startupPresentation === "headless") {
    yield* Console.log(yield* headlessServeOutput);
    return;
  }
  const target = config.devUrl?.toString() ?? (yield* resolveListeningOrigin);
  if (config.mode !== "desktop") {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    yield* announceStartupPairingUrl(yield* auth.issueStartupPairingUrl(target));
  }
  if (!config.noBrowser) yield* openBrowser(target);
});

const runStartupPhase = <A, E, R>(phase: string, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.withSpan(`server.startup.${phase}`, { attributes: { "startup.phase": phase } }),
  );

const make = Effect.fn("serverRuntimeStartup.make")(function* (options?: StartupOptions) {
  const config = yield* ServerConfig.ServerConfig;
  const lifecycleEvents = yield* ServerLifecycleEvents.ServerLifecycleEvents;
  const { descriptor: environment } = yield* ServerEnvironment.ServerEnvironment;
  const serving = yield* Deferred.make<void>();
  const ready = yield* Deferred.make<void, ServerRuntimeStartupError>();

  const startupError = (cause: unknown) =>
    new ServerRuntimeStartupError({
      mode: config.mode,
      host: config.host ?? null,
      port: config.port,
      cause,
    });

  yield* Effect.addFinalizer(() =>
    Deferred.fail(ready, startupError("Server runtime is shutting down.")),
  );

  const startup = Effect.gen(function* () {
    yield* runStartupPhase("http.serve", Deferred.await(serving));
    yield* runStartupPhase(
      "welcome.publish",
      lifecycleEvents.publish({ version: 1, type: "welcome", payload: { environment } }),
    );
    yield* options?.activate ?? Effect.void;
    yield* Deferred.succeed(ready, undefined);
    yield* runStartupPhase(
      "ready.publish",
      lifecycleEvents.publish({
        version: 1,
        type: "ready",
        payload: { at: DateTime.formatIso(yield* DateTime.now), environment },
      }),
    );
    yield* flushCompileCache;
    yield* runStartupPhase("presentation", presentStartup).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("startup presentation failed", { cause: Cause.pretty(cause) }),
      ),
    );
  }).pipe(
    Effect.withSpan("server.startup", {
      kind: "server",
      root: true,
      attributes: {
        "server.mode": config.mode,
        "server.port": config.port,
        "server.host": config.host ?? "default",
      },
    }),
  );

  yield* Effect.forkScoped(
    Effect.exit(startup).pipe(
      Effect.flatMap((exit) => {
        if (Exit.isSuccess(exit)) return Effect.void;
        const error = startupError(exit.cause);
        return Effect.logError("server runtime startup failed", {
          cause: Cause.pretty(exit.cause),
        }).pipe(
          Effect.andThen(Deferred.fail(ready, error)),
          Effect.andThen(options?.abort?.(error) ?? Effect.void),
        );
      }),
    ),
  );

  return ServerRuntimeStartup.of({
    awaitReady: Deferred.await(ready),
    markServing: Deferred.succeed(serving, undefined).pipe(Effect.asVoid),
  });
});

export const layer = (options?: StartupOptions) =>
  Layer.effect(ServerRuntimeStartup, make(options));
