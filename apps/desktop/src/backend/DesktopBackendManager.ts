import {
  DesktopBackendBootstrap,
  SERVER_EXIT_CODE_STATE_DIR_OWNED,
  type DatabaseMigrationProgress,
} from "@starter/contracts";
import {
  databaseMigrationProgress,
  isRunningDatabaseMigrations,
} from "@starter/shared/databaseMigrationLog";
import * as HostProcess from "@starter/shared/HostProcess";
import { waitForHttpReady as waitForHttpReadyShared } from "@starter/shared/httpReadiness";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopBackendConfiguration from "./DesktopBackendConfiguration.ts";
import * as DesktopBackendRecoveryProcess from "./DesktopBackendRecoveryProcess.ts";
import * as DesktopHomeOwner from "./DesktopHomeOwner.ts";

const INITIAL_RESTART_DELAY = Duration.millis(500);
const MAX_RESTART_DELAY = Duration.seconds(10);
/** Large state databases can take over a minute to become ready. */
export const BACKEND_READINESS_TIMEOUT = Duration.minutes(3);
const DEFAULT_BACKEND_READINESS_INTERVAL = Duration.millis(100);
const DEFAULT_BACKEND_READINESS_REQUEST_TIMEOUT = Duration.seconds(1);
const DEFAULT_BACKEND_OUTPUT_DRAIN_TIMEOUT = Duration.seconds(5);
// Consecutive failed starts, without a ready run between them, before the manager stops retrying.
const STARTUP_FAILURE_RESTART_ATTEMPTS = 3;
const STARTUP_FAILURE_OUTPUT_CHARS = 4_000;
const { logWarning: logBackendProcessWarning } =
  DesktopObservability.makeComponentLogger("desktop-backend-process");
const { logWarning: logBackendWarning, logError: logBackendError } =
  DesktopObservability.makeComponentLogger("desktop-backend");

export type BackendProcessOutputStream = "stdout" | "stderr";

export interface BackendProcessContext {
  readonly executablePath: string;
  readonly entryPath: string;
  readonly cwd: string;
  readonly httpBaseUrl: URL;
}

/** One readiness request and the test its answer must pass to count as this launch's backend. */
export interface BackendReadinessProbe {
  readonly path: string;
  readonly accept: (body: string) => Effect.Effect<boolean>;
}

export interface DesktopBackendStartConfig extends BackendProcessContext {
  readonly args: ReadonlyArray<string>;
  readonly env: Record<string, string | undefined>;
  readonly bootstrap: DesktopBackendBootstrap;
  /** Each evaluation yields a fresh challenge that only this launch's backend can answer. */
  readonly readinessProbe: Effect.Effect<BackendReadinessProbe>;
}

/** Written by the server as JSON lines on `bootstrap.controlFd`. */
export const DesktopBackendControlMessage = Schema.Struct({
  type: Schema.Literal("serverReady"),
});

interface BackendProcessExit {
  readonly code: Option.Option<number>;
  readonly reason: string;
}

const backendProcessContextSchema = {
  executablePath: Schema.String,
  entryPath: Schema.String,
  cwd: Schema.String,
  httpBaseUrl: Schema.URL,
};

export class BackendReadinessTimeoutError extends Schema.TaggedError<
  BackendReadinessTimeoutError,
  { readonly brand: unique symbol }
>()("BackendReadinessTimeoutError", {
  ...backendProcessContextSchema,
  timeoutMs: Schema.Number,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Timed out after ${this.timeoutMs}ms waiting for the desktop backend at ${this.httpBaseUrl.href} to become ready.`;
  }
}

/** Why a caller waiting for the backend got no ready server. */
export class DesktopBackendNotReadyError extends Schema.TaggedError<
  DesktopBackendNotReadyError,
  { readonly brand: unique symbol }
>()("DesktopBackendNotReadyError", {
  reason: Schema.Literals(["stopped", "startup-failed", "timed-out"]),
  detail: Schema.optional(Schema.String),
}) {
  override get message(): string {
    switch (this.reason) {
      case "startup-failed":
        return `The local server could not start (${this.detail ?? "unknown reason"}).`;
      case "timed-out":
        return "The local server did not become ready in time.";
      case "stopped":
        return "The local server is not running.";
    }
  }
}

export class BackendProcessBootstrapEncodeError extends Schema.TaggedError<
  BackendProcessBootstrapEncodeError,
  { readonly brand: unique symbol }
>()("BackendProcessBootstrapEncodeError", {
  ...backendProcessContextSchema,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to encode the desktop backend bootstrap payload for ${this.entryPath}.`;
  }
}

export class BackendProcessSpawnError extends Schema.TaggedError<
  BackendProcessSpawnError,
  { readonly brand: unique symbol }
>()("BackendProcessSpawnError", {
  ...backendProcessContextSchema,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to spawn desktop backend entry ${this.entryPath} with ${this.executablePath}.`;
  }
}

export class BackendProcessOutputReadError extends Schema.TaggedError<
  BackendProcessOutputReadError,
  { readonly brand: unique symbol }
>()("BackendProcessOutputReadError", {
  ...backendProcessContextSchema,
  pid: Schema.Number,
  streamName: Schema.Literals(["stdout", "stderr"]),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to read ${this.streamName} from desktop backend process ${this.pid}.`;
  }
}

export class BackendProcessExitStatusError extends Schema.TaggedError<
  BackendProcessExitStatusError,
  { readonly brand: unique symbol }
>()("BackendProcessExitStatusError", {
  ...backendProcessContextSchema,
  pid: Schema.Number,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to read the exit status of desktop backend process ${this.pid}.`;
  }
}

export const BackendProcessError = Schema.Union([
  BackendProcessBootstrapEncodeError,
  BackendProcessSpawnError,
  BackendProcessExitStatusError,
]);
export type BackendProcessError = typeof BackendProcessError.Type;

type TrackBackendProcess = (pid: number) => Effect.Effect<Effect.Effect<void>>;

interface RunBackendProcessOptions extends DesktopBackendStartConfig {
  readonly readinessTimeout?: Duration.Duration;
  readonly outputDrainTimeout?: Duration.Duration;
  readonly trackProcess?: TrackBackendProcess;
  readonly onStarted?: (pid: number) => Effect.Effect<void>;
  readonly onExitObserved?: () => Effect.Effect<void>;
  readonly onReady?: (pid: number) => Effect.Effect<void>;
  readonly onReadinessFailure?: (error: BackendReadinessTimeoutError) => Effect.Effect<void>;
  readonly onOutput?: (
    streamName: BackendProcessOutputStream,
    chunk: Uint8Array,
  ) => Effect.Effect<void>;
}

export interface DesktopBackendSnapshot {
  readonly desiredRunning: boolean;
  readonly ready: boolean;
  readonly activePid: Option.Option<number>;
  readonly restartAttempt: number;
  readonly restartScheduled: boolean;
}

export interface BackendStartupFailure {
  readonly reason: string;
  /** Tail of the last run's stdout and stderr. */
  readonly output: string;
}

export interface DesktopBackendInstance {
  readonly start: Effect.Effect<void>;
  /** Starts again only when the manager gave up after repeated failed starts. */
  readonly retryFailedStartup: Effect.Effect<void>;
  /** Timeout controls the warning; stop still waits for process teardown and exit. */
  readonly stop: (options?: { readonly timeout?: Duration.Duration }) => Effect.Effect<void>;
  readonly snapshot: Effect.Effect<DesktopBackendSnapshot>;
  /** Resolves with the ready run's config, or fails once the backend stops, gives up, or times out. */
  readonly waitForReady: (
    timeout: Duration.Duration,
  ) => Effect.Effect<DesktopBackendStartConfig, DesktopBackendNotReadyError>;
}

export interface BackendInstanceSpec {
  readonly configResolve: Effect.Effect<DesktopBackendStartConfig, { readonly message: string }>;
  readonly trackProcess?: TrackBackendProcess;
  /** Receives the ready run's URL and pid; reading current config could race a later restart. */
  readonly onReady?: (httpBaseUrl: URL, pid: number) => Effect.Effect<void>;
  readonly onStateDirOwned?: () => Effect.Effect<void>;
  /** Fires once the manager stops restarting a backend that keeps failing to start. */
  readonly onStartupFailure?: (failure: BackendStartupFailure) => Effect.Effect<void>;
}

interface ActiveBackendRun {
  readonly id: number;
  readonly scope: Scope.Closeable;
  readonly fiber: Option.Option<Fiber.Fiber<void, never>>;
  readonly pid: Option.Option<number>;
  readonly exitObserved: boolean;
  readonly stopRequested: boolean;
}

interface BackendManagerState {
  readonly desiredRunning: boolean;
  readonly ready: boolean;
  readonly config: Option.Option<DesktopBackendStartConfig>;
  readonly active: Option.Option<ActiveBackendRun>;
  /** Failed starts since the last ready run. */
  readonly restartAttempt: number;
  readonly restartFiber: Option.Option<Fiber.Fiber<void, never>>;
  readonly startupFailure: Option.Option<string>;
  readonly nextRunId: number;
}

const initialState: BackendManagerState = {
  desiredRunning: false,
  ready: false,
  config: Option.none(),
  active: Option.none(),
  restartAttempt: 0,
  restartFiber: Option.none(),
  startupFailure: Option.none(),
  nextRunId: 1,
};

const activePid = (active: Option.Option<ActiveBackendRun>): Option.Option<number> =>
  Option.flatMap(active, (run) => run.pid);

const withActiveRun =
  (runId: number, f: (run: ActiveBackendRun) => ActiveBackendRun) =>
  (state: BackendManagerState): BackendManagerState => ({
    ...state,
    active: Option.map(state.active, (run) => (run.id === runId ? f(run) : run)),
  });

const calculateRestartDelay = (attempt: number): Duration.Duration =>
  Duration.min(Duration.times(INITIAL_RESTART_DELAY, 2 ** attempt), MAX_RESTART_DELAY);

const closeRun = (
  run: ActiveBackendRun,
  parentScope: Scope.Scope,
  options?: { readonly timeout?: Duration.Duration },
) => {
  const waitForFiber = Option.match(run.fiber, {
    onNone: () => Effect.void,
    onSome: (fiber) => Fiber.await(fiber).pipe(Effect.asVoid),
  });
  const close = Scope.close(run.scope, Exit.void).pipe(
    Effect.withSpan("desktop.backend.closeScope"),
    Effect.andThen(waitForFiber.pipe(Effect.withSpan("desktop.backend.awaitRun"))),
  );
  const timeout = options?.timeout;

  if (!timeout) {
    return close;
  }

  return Effect.forkIn(close, parentScope, { startImmediately: true }).pipe(
    Effect.flatMap((closeFiber) =>
      Fiber.await(closeFiber).pipe(
        Effect.timeoutOption(timeout),
        Effect.tap((completed) =>
          Option.isNone(completed)
            ? logBackendProcessWarning("backend shutdown exceeded timeout; waiting for exit", {
                timeoutMs: Duration.toMillis(timeout),
              })
            : Effect.void,
        ),
        // Parent-scope interruption still finishes release; do not cancel sibling stops.
        Effect.andThen(Fiber.await(closeFiber)),
        Effect.asVoid,
      ),
    ),
  );
};

const waitForHttpReady = Effect.fnUntraced(function* (
  options: BackendProcessContext & {
    readonly timeout: Duration.Duration;
    readonly readinessProbe: Effect.Effect<BackendReadinessProbe>;
  },
): Effect.fn.Return<void, BackendReadinessTimeoutError, HttpClient.HttpClient> {
  const probe = yield* options.readinessProbe;
  return yield* waitForHttpReadyShared({
    baseUrl: options.httpBaseUrl.href,
    path: probe.path,
    accept: probe.accept,
    timeoutMs: Duration.toMillis(options.timeout),
    intervalMs: Duration.toMillis(DEFAULT_BACKEND_READINESS_INTERVAL),
    probeTimeoutMs: Duration.toMillis(DEFAULT_BACKEND_READINESS_REQUEST_TIMEOUT),
    makeError: ({ cause }) =>
      new BackendReadinessTimeoutError({
        executablePath: options.executablePath,
        entryPath: options.entryPath,
        cwd: options.cwd,
        httpBaseUrl: options.httpBaseUrl,
        timeoutMs: Duration.toMillis(options.timeout),
        cause,
      }),
  });
});

const encodeBootstrapJson = Schema.encodeEffect(Schema.fromJsonString(DesktopBackendBootstrap));
const decodeControlLine = Schema.decodeUnknownEffect(
  Schema.fromJsonString(DesktopBackendControlMessage),
);

export const runBackendProcess = Effect.fn("runBackendProcess")(function* (
  options: RunBackendProcessOptions,
): Effect.fn.Return<
  BackendProcessExit,
  BackendProcessError,
  ChildProcessSpawner.ChildProcessSpawner | HttpClient.HttpClient | Scope.Scope
> {
  const context: BackendProcessContext = {
    executablePath: options.executablePath,
    entryPath: options.entryPath,
    cwd: options.cwd,
    httpBaseUrl: options.httpBaseUrl,
  };
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const bootstrapJson = yield* encodeBootstrapJson(options.bootstrap).pipe(
    Effect.mapError((cause) => new BackendProcessBootstrapEncodeError({ ...context, cause })),
  );
  const onOutput = options.onOutput ?? (() => Effect.void);
  const controlFd = options.bootstrap.controlFd;
  const additionalFds: Record<`fd${number}`, ChildProcess.AdditionalFdConfig> = {
    fd3: { type: "input", stream: Stream.encodeText(Stream.make(`${bootstrapJson}\n`)) },
  };
  if (controlFd !== undefined) {
    additionalFds[`fd${controlFd}`] = { type: "output" };
  }
  const command = ChildProcess.make(options.executablePath, options.args, {
    cwd: options.cwd,
    env: options.env,
    extendEnv: true,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    killSignal: "SIGTERM",
    forceKillAfter: DesktopBackendConfiguration.BACKEND_TERMINATE_GRACE,
    additionalFds,
  });

  const handle = yield* spawner
    .spawn(command)
    .pipe(Effect.mapError((cause) => new BackendProcessSpawnError({ ...context, cause })));
  const pid = Number(handle.pid);
  // The child has a deadline for reading fd 3. Keep recovery bookkeeping off its startup path.
  const tracking = options.trackProcess
    ? yield* options.trackProcess(pid).pipe(Effect.forkScoped)
    : undefined;
  const serverReady = yield* Deferred.make<void>();

  yield* options.onStarted?.(pid) ?? Effect.void;
  if (controlFd !== undefined) {
    yield* handle.getOutputFd(controlFd).pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.filter((line) => line.trim().length > 0),
      Stream.runForEach((line) =>
        decodeControlLine(line).pipe(
          Effect.andThen(Deferred.succeed(serverReady, undefined)),
          Effect.catchCause((cause) =>
            logBackendProcessWarning("ignored invalid backend control message", {
              fd: controlFd,
              cause: Cause.pretty(cause),
            }),
          ),
        ),
      ),
      Effect.catchCause((cause) =>
        logBackendProcessWarning("backend control stream stopped", {
          fd: controlFd,
          cause: Cause.pretty(cause),
        }),
      ),
      Effect.forkScoped,
    );
  }

  const drainOutput = (streamName: BackendProcessOutputStream) =>
    (streamName === "stdout" ? handle.stdout : handle.stderr).pipe(
      Stream.mapError(
        (cause) => new BackendProcessOutputReadError({ ...context, pid, streamName, cause }),
      ),
      Stream.runForEach((chunk) => onOutput(streamName, chunk)),
      Effect.catchTags({
        BackendProcessOutputReadError: (error) =>
          logBackendProcessWarning("backend output stream failed", { error: error.message }),
      }),
      Effect.forkScoped,
    );
  const outputFibers = [yield* drainOutput("stdout"), yield* drainOutput("stderr")];

  const readinessTimeout = options.readinessTimeout ?? BACKEND_READINESS_TIMEOUT;
  // A backend with a control channel reports readiness there once its listener is up. Without
  // one, the HMAC probe proves the listener belongs to this launch.
  const awaitReady =
    controlFd === undefined
      ? waitForHttpReady({
          ...context,
          timeout: readinessTimeout,
          readinessProbe: options.readinessProbe,
        })
      : Deferred.await(serverReady).pipe(
          Effect.timeoutOrElse({
            duration: readinessTimeout,
            orElse: () =>
              Effect.fail(
                new BackendReadinessTimeoutError({
                  ...context,
                  timeoutMs: Duration.toMillis(readinessTimeout),
                  cause: "The backend did not signal readiness on its control channel.",
                }),
              ),
          }),
        );
  const probeReadiness = awaitReady.pipe(
    Effect.andThen(options.onReady?.(pid) ?? Effect.void),
    Effect.as(true),
    Effect.catchTags({
      BackendReadinessTimeoutError: (error) =>
        (options.onReadinessFailure?.(error) ?? Effect.void).pipe(Effect.as(false)),
    }),
  );
  // A migrating backend keeps its process; keep probing until it answers or exits.
  yield* probeReadiness.pipe(Effect.repeat({ while: (ready) => !ready }), Effect.forkScoped);

  const exit = yield* handle.exitStatus.pipe(
    Effect.withSpan("desktop.backendProcess.awaitExit"),
    Effect.map((status): BackendProcessExit =>
      status._tag === "Exited"
        ? { code: Option.some(status.code), reason: `code=${status.code}` }
        : { code: Option.none(), reason: `killed by ${status.signal}` },
    ),
    Effect.mapError((cause) => new BackendProcessExitStatusError({ ...context, pid, cause })),
    Effect.exit,
  );
  yield* options.onExitObserved?.() ?? Effect.void;
  // A cancelled run may leave a survivor. Only forget after observing a real exit.
  if (tracking && Exit.isSuccess(exit)) {
    const forgetProcess = yield* Fiber.join(tracking);
    yield* forgetProcess;
  }
  yield* Effect.forEach(outputFibers, Fiber.await, {
    concurrency: "unbounded",
    discard: true,
  }).pipe(
    Effect.timeout(options.outputDrainTimeout ?? DEFAULT_BACKEND_OUTPUT_DRAIN_TIMEOUT),
    Effect.ignore,
    Effect.withSpan("desktop.backendProcess.drainOutput"),
  );
  if (Exit.isFailure(exit)) {
    return yield* Effect.failCause(exit.cause);
  }
  return exit.value;
});

export const makeBackendInstance = Effect.fn("makeBackendInstance")(function* (
  spec: BackendInstanceSpec,
): Effect.fn.Return<
  DesktopBackendInstance,
  never,
  | FileSystem.FileSystem
  | ChildProcessSpawner.ChildProcessSpawner
  | HttpClient.HttpClient
  | DesktopObservability.DesktopBackendOutputLog
  | Scope.Scope
> {
  const parentScope = yield* Scope.Scope;
  const fileSystem = yield* FileSystem.FileSystem;
  const backendOutputLog = yield* DesktopObservability.DesktopBackendOutputLog;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const state = yield* SubscriptionRef.make(initialState);
  const mutex = yield* Semaphore.make(1);
  const outputTail = yield* Ref.make("");
  const migrationProgress = yield* Ref.make<DatabaseMigrationProgress | null>(null);
  // One streaming decoder per stream keeps UTF-8 characters split across chunks intact.
  const makeOutputDecoders = () => ({ stdout: new TextDecoder(), stderr: new TextDecoder() });
  let outputDecoders = makeOutputDecoders();

  const updateActiveRun = (runId: number, f: (run: ActiveBackendRun) => ActiveBackendRun) =>
    SubscriptionRef.update(state, withActiveRun(runId, f));

  const snapshot = SubscriptionRef.get(state).pipe(
    Effect.map((current): DesktopBackendSnapshot => ({
      desiredRunning: current.desiredRunning,
      ready: current.ready,
      activePid: activePid(current.active),
      restartAttempt: current.restartAttempt,
      restartScheduled: Option.isSome(current.restartFiber),
    })),
  );

  const cancelRestart = Effect.gen(function* () {
    const restartFiber = yield* SubscriptionRef.modify(state, (current) => [
      current.restartFiber,
      { ...current, restartFiber: Option.none() },
    ]);
    yield* Option.match(restartFiber, {
      onNone: () => Effect.void,
      onSome: (fiber) => Fiber.interrupt(fiber).pipe(Effect.asVoid),
    });
  });

  const start: Effect.Effect<void> = Effect.suspend(() =>
    mutex.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* SubscriptionRef.get(state);
        if (Option.isSome(current.active)) {
          if (!current.desiredRunning) {
            yield* SubscriptionRef.update(state, (latest) => ({ ...latest, desiredRunning: true }));
          }
          return;
        }

        yield* cancelRestart;
        yield* SubscriptionRef.update(state, (latest) => ({
          ...latest,
          desiredRunning: true,
          ready: false,
          startupFailure: Option.none(),
        }));
        const config = yield* spec.configResolve.pipe(
          Effect.tapError((error) =>
            logBackendError("failed to generate desktop backend configuration", {
              cause: error.message,
            }),
          ),
          Effect.option,
        );
        if (Option.isNone(config)) {
          yield* scheduleRestart("failed to generate desktop backend configuration");
          return;
        }
        const entryExists = yield* fileSystem
          .exists(config.value.entryPath)
          .pipe(Effect.orElseSucceed(() => false));
        yield* SubscriptionRef.update(state, (latest) => ({
          ...latest,
          config: Option.some(config.value),
        }));

        if (!entryExists) {
          yield* scheduleRestart(`missing server entry at ${config.value.entryPath}`);
          return;
        }

        const runScope = yield* Scope.make("sequential");
        const runId = yield* SubscriptionRef.modify(state, (latest) => [
          latest.nextRunId,
          {
            ...latest,
            active: Option.some({
              id: latest.nextRunId,
              scope: runScope,
              fiber: Option.none(),
              pid: Option.none(),
              exitObserved: false,
              stopRequested: false,
            } satisfies ActiveBackendRun),
            nextRunId: latest.nextRunId + 1,
          },
        ]);

        const finalizeRun = Effect.fn("desktop.backend.finalizeRun")(function* (
          reason: string,
          exitCode?: number,
        ) {
          yield* mutex.withPermits(1)(
            Effect.gen(function* () {
              const finished = yield* SubscriptionRef.modify(state, (latest) => {
                const currentRun = Option.getOrUndefined(latest.active);
                if (currentRun?.id !== runId) {
                  return [Option.none(), latest] as const;
                }
                const next: BackendManagerState = {
                  ...latest,
                  active: Option.none(),
                  ready: false,
                };
                return [Option.some({ run: currentRun, next }), next] as const;
              });
              if (Option.isNone(finished)) {
                return;
              }
              const { run, next } = finished.value;

              yield* Ref.set(migrationProgress, null);
              if (Option.isSome(run.pid)) {
                if (run.exitObserved && !run.stopRequested) {
                  yield* backendOutputLog.persistFailure({
                    details: `pid=${run.pid.value} ${reason}`,
                  });
                } else {
                  yield* backendOutputLog.discardSession;
                }
              }

              if (!next.desiredRunning) {
                return;
              }
              if (exitCode === SERVER_EXIT_CODE_STATE_DIR_OWNED && !run.stopRequested) {
                yield* SubscriptionRef.update(state, (latest) => ({
                  ...latest,
                  desiredRunning: false,
                }));
                yield* (spec.onStateDirOwned?.() ?? Effect.void).pipe(Effect.ignore);
                return;
              }
              yield* scheduleRestart(reason);
            }),
          );
        });

        const program = runBackendProcess({
          ...config.value,
          ...(spec.trackProcess === undefined ? {} : { trackProcess: spec.trackProcess }),
          onStarted: Effect.fn("desktop.backend.onStarted")(function* (pid) {
            yield* updateActiveRun(runId, (run) => ({ ...run, pid: Option.some(pid) }));
            yield* Ref.set(outputTail, "");
            yield* Ref.set(migrationProgress, null);
            outputDecoders = makeOutputDecoders();
            yield* backendOutputLog.beginSession({
              details: `pid=${pid} port=${config.value.bootstrap.port} cwd=${config.value.cwd}`,
            });
          }),
          onExitObserved: () => updateActiveRun(runId, (run) => ({ ...run, exitObserved: true })),
          onReady: Effect.fn("desktop.backend.onReady")(function* (pid) {
            const isCurrentRun = yield* SubscriptionRef.modify(state, (latest) => {
              const activeRun = Option.getOrUndefined(latest.active);
              if (activeRun?.id !== runId) {
                return [false, latest] as const;
              }
              return [true, { ...latest, restartAttempt: 0, ready: true }] as const;
            });
            if (!isCurrentRun) {
              return;
            }
            yield* Ref.set(migrationProgress, null);
            yield* spec.onReady?.(config.value.httpBaseUrl, pid) ?? Effect.void;
          }),
          onReadinessFailure: Effect.fn("desktop.backend.onReadinessFailure")(function* (error) {
            if (
              (yield* Ref.get(migrationProgress)) !== null ||
              isRunningDatabaseMigrations(yield* Ref.get(outputTail))
            ) {
              yield* logBackendWarning("backend is still migrating its database; waiting", {
                error: error.message,
              });
              return;
            }
            yield* logBackendWarning("backend readiness check failed during bootstrap", {
              error: error.message,
            });
            yield* backendOutputLog.persistFailureSnapshot({ details: error.message });
          }),
          onOutput: (streamName, chunk) =>
            Ref.modify(outputTail, (tail) => {
              const output = tail + outputDecoders[streamName].decode(chunk, { stream: true });
              // A cut through a surrogate pair would leave a lone surrogate in the tail.
              return [output, output.slice(-STARTUP_FAILURE_OUTPUT_CHARS).toWellFormed()];
            }).pipe(
              Effect.flatMap((output) =>
                Effect.gen(function* () {
                  const latest = yield* SubscriptionRef.get(state);
                  if (
                    !latest.ready &&
                    Option.isSome(latest.active) &&
                    latest.active.value.id === runId
                  ) {
                    yield* Ref.update(migrationProgress, (previous) =>
                      databaseMigrationProgress(output, previous),
                    );
                  }
                }),
              ),
              Effect.andThen(backendOutputLog.writeOutputChunk(streamName, chunk)),
            ),
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Scope.provide(runScope),
          Effect.matchEffect({
            onFailure: (error) => finalizeRun(error.message),
            onSuccess: (exit) => finalizeRun(exit.reason, Option.getOrUndefined(exit.code)),
          }),
          Effect.ensuring(Scope.close(runScope, Exit.void).pipe(Effect.ignore)),
        );

        const fiber = yield* Effect.forkIn(program, parentScope);
        yield* updateActiveRun(runId, (run) => ({ ...run, fiber: Option.some(fiber) }));
      }),
    ),
  ).pipe(Effect.withSpan("desktop.backend.start"));

  const scheduleRestart = Effect.fn("desktop.backend.scheduleRestart")(function* (reason: string) {
    const decision = yield* SubscriptionRef.modify(
      state,
      (
        latest,
      ): readonly [
        (
          | { readonly _tag: "Skip" }
          | { readonly _tag: "GiveUp" }
          | {
              readonly _tag: "Restart";
              readonly delay: Duration.Duration;
            }
        ),
        BackendManagerState,
      ] => {
        if (!latest.desiredRunning || Option.isSome(latest.restartFiber)) {
          return [{ _tag: "Skip" }, latest];
        }
        if (latest.restartAttempt >= STARTUP_FAILURE_RESTART_ATTEMPTS) {
          return [
            { _tag: "GiveUp" },
            { ...latest, desiredRunning: false, startupFailure: Option.some(reason) },
          ];
        }
        return [
          { _tag: "Restart", delay: calculateRestartDelay(latest.restartAttempt) },
          { ...latest, restartAttempt: latest.restartAttempt + 1 },
        ];
      },
    );
    if (decision._tag === "Skip") {
      return;
    }
    if (decision._tag === "GiveUp") {
      yield* logBackendError("backend failed to start repeatedly; not restarting it", {
        reason,
        restarts: STARTUP_FAILURE_RESTART_ATTEMPTS,
      });
      const output = yield* Ref.get(outputTail);
      yield* (spec.onStartupFailure?.({ reason, output }) ?? Effect.void).pipe(Effect.ignore);
      return;
    }

    yield* logBackendError("backend exited unexpectedly; restart scheduled", {
      reason,
      delayMs: Duration.toMillis(decision.delay),
    });
    const restartFiber = yield* Effect.forkIn(
      Effect.sleep(decision.delay).pipe(
        Effect.andThen(
          SubscriptionRef.modify(state, (latest) => [
            latest.desiredRunning,
            { ...latest, restartFiber: Option.none() },
          ]),
        ),
        Effect.flatMap((shouldRestart) => (shouldRestart ? start : Effect.void)),
        Effect.catchCause((cause) =>
          logBackendError("desktop backend restart fiber failed", {
            cause: Cause.pretty(cause),
          }),
        ),
      ),
      parentScope,
    );
    yield* SubscriptionRef.update(state, (latest) =>
      Option.isNone(latest.restartFiber)
        ? { ...latest, restartFiber: Option.some(restartFiber) }
        : latest,
    );
  });

  const stop = Effect.fn("desktop.backend.stop")(function* (options?: {
    readonly timeout?: Duration.Duration;
  }) {
    const { active, restartFiber } = yield* mutex.withPermits(1)(
      SubscriptionRef.modify(state, (latest) => {
        const active = Option.map(latest.active, (run) =>
          run.exitObserved ? run : { ...run, stopRequested: true },
        );
        return [
          { active, restartFiber: latest.restartFiber },
          {
            ...latest,
            desiredRunning: false,
            ready: false,
            active,
            restartFiber: Option.none<Fiber.Fiber<void, never>>(),
            startupFailure: Option.none<string>(),
          },
        ] as const;
      }),
    );

    yield* Option.match(restartFiber, {
      onNone: () => Effect.void,
      onSome: (fiber) => Fiber.interrupt(fiber).pipe(Effect.asVoid),
    });
    yield* Option.match(active, {
      onNone: () => Effect.void,
      // The enclosing operation owns the span for this inline handler.
      onSome: Effect.fnUntraced(function* (run) {
        yield* closeRun(run, parentScope, options);
        const cleanup = yield* mutex.withPermits(1)(
          SubscriptionRef.modify(
            state,
            (
              latest,
            ): readonly [
              { readonly needsCleanup: boolean; readonly shouldStart: boolean },
              BackendManagerState,
            ] => {
              const current = Option.getOrUndefined(latest.active);
              if (current?.id !== run.id) {
                return [
                  {
                    needsCleanup: false,
                    shouldStart:
                      latest.desiredRunning &&
                      Option.isNone(latest.active) &&
                      Option.isNone(latest.restartFiber),
                  },
                  latest,
                ];
              }
              return [
                { needsCleanup: true, shouldStart: latest.desiredRunning },
                { ...latest, active: Option.none<ActiveBackendRun>() },
              ];
            },
          ),
        );
        if (cleanup.needsCleanup) {
          yield* backendOutputLog.discardSession;
        }
        if (cleanup.shouldStart) {
          yield* start;
        }
      }),
    });
  });

  const retryFailedStartup = SubscriptionRef.modify(state, (latest) =>
    Option.isSome(latest.startupFailure)
      ? ([true, { ...latest, restartAttempt: 0 }] as const)
      : ([false, latest] as const),
  ).pipe(
    Effect.flatMap((failed) => (failed ? start : Effect.void)),
    Effect.withSpan("desktop.backend.retryFailedStartup"),
  );

  const waitForReady = Effect.fn("DesktopBackendManager.waitForReady")(function* (
    timeout: Duration.Duration,
  ) {
    const settled = yield* SubscriptionRef.changes(state).pipe(
      Stream.filter((current) => current.ready || !current.desiredRunning),
      Stream.runHead,
      Effect.timeoutOption(timeout),
      Effect.map(Option.flatten),
    );
    if (Option.isNone(settled)) {
      return yield* new DesktopBackendNotReadyError({ reason: "timed-out" });
    }
    const current = settled.value;
    if (current.ready && Option.isSome(current.config)) {
      return current.config.value;
    }
    return yield* Option.match(current.startupFailure, {
      onNone: () => new DesktopBackendNotReadyError({ reason: "stopped" }),
      onSome: (detail) => new DesktopBackendNotReadyError({ reason: "startup-failed", detail }),
    });
  });

  yield* Effect.addFinalizer(() => stop());

  return {
    start,
    retryFailedStartup,
    stop,
    snapshot,
    waitForReady,
  } satisfies DesktopBackendInstance;
});

export class DesktopBackendManager extends Context.Service<
  DesktopBackendManager,
  DesktopBackendInstance
>()("@starter/desktop/backend/DesktopBackendManager") {}

const { logInfo: logRecoveryInfo, logWarning: logRecoveryWarning } =
  DesktopObservability.makeComponentLogger("desktop-backend-recovery");

/** Recovery needs native process identity: /proc on Linux, and audit tokens only in a signed macOS build. */
const makeRecovery = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const supported =
    environment.platform === "linux" ||
    (environment.platform === "darwin" && environment.isPackaged);
  if (!supported) return undefined;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  return DesktopBackendRecoveryProcess.make({
    appDataDirectory: environment.appDataDirectory,
    stateDir: environment.stateDir,
    executablePath: yield* HostProcess.ExecutablePath,
    env: yield* HostProcess.Environment,
    onRecovery: (pid) =>
      runFork(logRecoveryInfo("recovering a backend left by a previous desktop", { pid })),
    onError: (operation) =>
      runFork(logRecoveryWarning("desktop backend recovery failed", { operation })),
  });
});

/** Stops a backend that a crashed desktop left holding this state directory. */
export const recoverLocalBackend = makeRecovery.pipe(
  Effect.flatMap((recovery) =>
    recovery === undefined ? Effect.void : Effect.promise((signal) => recovery.recover(signal)),
  ),
  Effect.withSpan("desktop.backend.recoverLocalBackend"),
);

const make = Effect.gen(function* () {
  const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  const electronApp = yield* ElectronApp.ElectronApp;
  const recovery = yield* makeRecovery;
  const homeOwnerContext = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | DesktopEnvironment.DesktopEnvironment
  >();

  return yield* makeBackendInstance({
    configResolve: configuration.resolve,
    ...(recovery === undefined
      ? {}
      : {
          trackProcess: (pid) =>
            Effect.promise(() => recovery.track(pid)).pipe(
              Effect.map((forget) => (forget === undefined ? Effect.void : Effect.promise(forget))),
            ),
        }),
    // Absorb window errors so readiness can reset restartAttempt.
    onReady: (httpBaseUrl) =>
      desktopWindow.handleBackendReady(httpBaseUrl).pipe(
        Effect.catch((error) =>
          logBackendWarning("failed to open main window after backend readiness", {
            error: error.message,
          }),
        ),
      ),
    // The renderer reports the failure and offers a retry, so a window must exist to show it.
    onStartupFailure: () =>
      desktopWindow.ensureMain.pipe(
        Effect.asVoid,
        Effect.catch((error) =>
          logBackendWarning("failed to open main window after backend startup failure", {
            error: error.message,
          }),
        ),
      ),
    onStateDirOwned: () =>
      DesktopHomeOwner.readLiveHomeOwner().pipe(
        Effect.flatMap((owner) =>
          electronDialog.showErrorBox(
            "This data directory is in use",
            DesktopHomeOwner.homeOwnedMessage(owner),
          ),
        ),
        Effect.provideContext(homeOwnerContext),
        Effect.andThen(electronApp.quit),
      ),
  });
});

export const layer = Layer.effect(DesktopBackendManager, make);
