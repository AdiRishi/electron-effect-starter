import { assert, describe, it } from "@effect/vitest";
import { DesktopBackendBootstrap, SERVER_EXIT_CODE_STATE_DIR_OWNED } from "@starter/contracts";
import {
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
} from "@starter/shared/databaseMigrationLog";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { vi } from "vitest";

vi.mock("electron", () => ({}));

import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopBackendConfiguration from "./DesktopBackendConfiguration.ts";
import * as DesktopBackendManager from "./DesktopBackendManager.ts";

const CONTROL_FD = 4;

const bootstrap = Schema.decodeSync(DesktopBackendBootstrap)({
  port: 3773,
  host: "127.0.0.1",
  desktopBootstrapSecret: "bootstrap-secret",
  desktopReadinessSecret: "readiness-secret",
  controlFd: CONTROL_FD,
  stateDir: "/home/user/.electron-effect-starter/userdata",
});
const { controlFd: _controlFd, ...bootstrapWithoutControl } = bootstrap;
const decodeBootstrapJson = Schema.decodeEffect(Schema.fromJsonString(DesktopBackendBootstrap));

const baseConfig: DesktopBackendManager.DesktopBackendStartConfig = {
  executablePath: "/electron",
  entryPath: "/server/bin.mjs",
  cwd: "/server",
  args: ["/server/bin.mjs", "--bootstrap-fd", "3"],
  env: { ELECTRON_RUN_AS_NODE: "1" },
  httpBaseUrl: new URL("http://127.0.0.1:3773"),
  bootstrap,
  readinessProbe: Effect.succeed({
    path: "/.well-known/starter/desktop-readiness?challenge=abc",
    accept: (body: string) => Effect.succeed(body === "proof-for-abc"),
  }),
};

const readyLine = `${JSON.stringify({ type: "serverReady" })}\n`;

const readyControlChannel = Stream.encodeText(Stream.make(readyLine));

/** A child whose output, control channel, and exit the test scripts. */
const makeProcess = (input: {
  readonly exitCode: Effect.Effect<ChildProcessSpawner.ExitCode>;
  readonly stdout?: Stream.Stream<Uint8Array>;
  readonly stderr?: Stream.Stream<Uint8Array>;
  readonly controlChannel?: Stream.Stream<Uint8Array>;
}) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: input.stdout ?? Stream.empty,
    stderr: input.stderr ?? Stream.empty,
    all: input.stdout ?? Stream.empty,
    exitCode: input.exitCode,
    exitStatus: input.exitCode.pipe(Effect.map((code) => ({ _tag: "Exited", code }))),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: (fd) =>
      fd === CONTROL_FD ? (input.controlChannel ?? Stream.empty) : Stream.empty,
    unref: Effect.succeed(Effect.void),
  });

/** Spawns a running child that, like a real one, ends when its spawn scope closes. */
const spawnRunning = (input: {
  readonly exit: Deferred.Deferred<ChildProcessSpawner.ExitCode>;
  readonly controlChannel?: Stream.Stream<Uint8Array>;
}) =>
  Effect.acquireRelease(
    Effect.succeed(
      makeProcess({
        exitCode: Deferred.await(input.exit),
        ...(input.controlChannel === undefined ? {} : { controlChannel: input.controlChannel }),
      }),
    ),
    () => Deferred.succeed(input.exit, ChildProcessSpawner.ExitCode(0)),
  );

/** Spawns children that exit with code 1 at once. */
const spawnCrashing = (spawns: Ref.Ref<number>) => () =>
  Ref.update(spawns, (count) => count + 1).pipe(
    Effect.as(makeProcess({ exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)) })),
  );

const layerHttpClient = (
  respond: (request: HttpClientRequest.HttpClientRequest) => Effect.Effect<string>,
) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      respond(request).pipe(
        Effect.map((body) => HttpClientResponse.fromWeb(request, new Response(body))),
      ),
    ),
  );

const layerSilentHttpClient = layerHttpClient(() => Effect.never);

const makeTestInstance = (input: {
  readonly spawn: ChildProcessSpawner.ChildProcessSpawner["Service"]["spawn"];
  readonly httpClient?: Layer.Layer<HttpClient.HttpClient>;
  readonly config?: DesktopBackendManager.DesktopBackendStartConfig;
  readonly spec?: Omit<DesktopBackendManager.BackendInstanceSpec, "configResolve">;
  readonly backendOutputLog?: Partial<DesktopObservability.DesktopBackendOutputLog["Service"]>;
}) =>
  DesktopBackendManager.makeBackendInstance({
    configResolve: Effect.succeed(input.config ?? baseConfig),
    ...input.spec,
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        FileSystem.layerNoop({ exists: () => Effect.succeed(true) }),
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(input.spawn),
        ),
        input.httpClient ?? layerSilentHttpClient,
        Layer.succeed(DesktopObservability.DesktopBackendOutputLog, {
          beginSession: () => Effect.void,
          writeOutputChunk: () => Effect.void,
          persistFailureSnapshot: () => Effect.void,
          persistFailure: () => Effect.void,
          discardSession: Effect.void,
          ...input.backendOutputLog,
        }),
      ),
    ),
  );

describe("DesktopBackendManager", () => {
  it.effect("hands the backend its bootstrap on fd 3 and a control channel on its own fd", () =>
    Effect.gen(function* () {
      const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const spawned = yield* Deferred.make<{
        readonly command: ChildProcess.StandardCommand;
        readonly bootstrapJson: string;
      }>();
      const instance = yield* makeTestInstance({
        spawn: (command) =>
          Effect.gen(function* () {
            assert.strictEqual(command._tag, "StandardCommand");
            if (command._tag !== "StandardCommand") return yield* Effect.die("piped command");
            const fd3 = command.options.additionalFds?.fd3;
            const bootstrapJson =
              typeof fd3 === "object" && fd3.type === "input" && fd3.stream
                ? yield* fd3.stream.pipe(Stream.decodeText(), Stream.mkString)
                : "";
            yield* Deferred.succeed(spawned, { command, bootstrapJson });
            return yield* spawnRunning({ exit });
          }),
      });

      yield* instance.start;
      const { command, bootstrapJson } = yield* Deferred.await(spawned);

      assert.strictEqual(command.command, "/electron");
      assert.deepStrictEqual(command.args, ["/server/bin.mjs", "--bootstrap-fd", "3"]);
      assert.strictEqual(command.options.cwd, "/server");
      assert.strictEqual(command.options.extendEnv, true);
      assert.deepStrictEqual(command.options.additionalFds?.[`fd${CONTROL_FD}`], {
        type: "output",
      });
      assert.deepStrictEqual(yield* decodeBootstrapJson(bootstrapJson.trim()), bootstrap);
      yield* instance.stop();
    }).pipe(Effect.scoped),
  );

  it.effect("is ready once the server announces it on the control channel", () =>
    Effect.gen(function* () {
      const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const announce = yield* Deferred.make<void>();
      const readyUrls: Array<string> = [];
      const instance = yield* makeTestInstance({
        spawn: () =>
          spawnRunning({
            exit,
            controlChannel: Stream.fromEffect(Deferred.await(announce)).pipe(
              Stream.flatMap(() => Stream.encodeText(Stream.make(readyLine))),
            ),
          }),
        spec: {
          onReady: (url) => Effect.sync(() => void readyUrls.push(url.href)),
        },
      });

      yield* instance.start;
      const early = yield* instance
        .waitForReady(Duration.seconds(15))
        .pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust(Duration.seconds(15));
      assert.strictEqual((yield* Fiber.join(early)).reason, "timed-out");

      yield* Deferred.succeed(announce, undefined);
      const config = yield* instance.waitForReady(Duration.seconds(15));
      assert.strictEqual(config.httpBaseUrl.href, "http://127.0.0.1:3773/");
      assert.deepStrictEqual(readyUrls, ["http://127.0.0.1:3773/"]);

      yield* instance.stop();
      const stopped = yield* instance.waitForReady(Duration.seconds(15)).pipe(Effect.flip);
      assert.strictEqual(stopped.reason, "stopped");
    }).pipe(Effect.scoped),
  );

  it.effect("with a control channel, ignores a listener that answers the readiness probe", () =>
    Effect.gen(function* () {
      const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const announce = yield* Deferred.make<void>();
      const instance = yield* makeTestInstance({
        spawn: () =>
          spawnRunning({
            exit,
            controlChannel: Stream.fromEffect(Deferred.await(announce)).pipe(
              Stream.flatMap(() => Stream.encodeText(Stream.make(readyLine))),
            ),
          }),
        httpClient: layerHttpClient(() => Effect.succeed("proof-for-abc")),
      });

      yield* instance.start;
      yield* TestClock.adjust(Duration.seconds(30));
      assert.isFalse((yield* instance.snapshot).ready);

      yield* Deferred.succeed(announce, undefined);
      yield* instance.waitForReady(Duration.seconds(1));
      assert.isTrue((yield* instance.snapshot).ready);
      yield* instance.stop();
    }).pipe(Effect.scoped),
  );

  it.effect("without a control channel, is ready only once the listener proves this launch", () =>
    Effect.gen(function* () {
      const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const answersAsLaunch = yield* Ref.make(false);
      const probedUrls = new Set<string>();
      const instance = yield* makeTestInstance({
        config: { ...baseConfig, bootstrap: bootstrapWithoutControl },
        spawn: () => spawnRunning({ exit }),
        httpClient: layerHttpClient((request) =>
          Effect.sync(() => void probedUrls.add(request.url)).pipe(
            Effect.andThen(Ref.get(answersAsLaunch)),
            Effect.map((asLaunch) => (asLaunch ? "proof-for-abc" : "{}")),
          ),
        ),
      });

      yield* instance.start;
      yield* TestClock.adjust(Duration.seconds(5));
      assert.isFalse((yield* instance.snapshot).ready);
      assert.deepStrictEqual(
        [...probedUrls],
        ["http://127.0.0.1:3773/.well-known/starter/desktop-readiness?challenge=abc"],
      );

      yield* Ref.set(answersAsLaunch, true);
      yield* TestClock.adjust(Duration.seconds(1));
      assert.isTrue((yield* instance.snapshot).ready);
      yield* instance.stop();
    }).pipe(Effect.scoped),
  );

  it.effect("stops for good when another server owns the state directory", () =>
    Effect.gen(function* () {
      let spawns = 0;
      let refusals = 0;
      const refused = yield* Deferred.make<void>();
      const instance = yield* makeTestInstance({
        spawn: () =>
          Effect.sync(() => {
            spawns += 1;
            return makeProcess({
              exitCode: Effect.succeed(
                ChildProcessSpawner.ExitCode(SERVER_EXIT_CODE_STATE_DIR_OWNED),
              ),
            });
          }),
        spec: {
          onStateDirOwned: () =>
            Effect.sync(() => void (refusals += 1)).pipe(
              Effect.andThen(Deferred.succeed(refused, undefined)),
              Effect.asVoid,
            ),
        },
      });

      yield* instance.start;
      yield* Deferred.await(refused);
      yield* TestClock.adjust(Duration.minutes(1));

      const snapshot = yield* instance.snapshot;
      assert.isFalse(snapshot.desiredRunning);
      assert.isFalse(snapshot.restartScheduled);
      assert.strictEqual(spawns, 1);
      assert.strictEqual(refusals, 1);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps restarting a backend that fails to start, backing off up to 10 seconds", () =>
    Effect.gen(function* () {
      const spawns = yield* Ref.make(0);
      const firstCrash = yield* Deferred.make<void>();
      let reports = 0;
      const instance = yield* makeTestInstance({
        spawn: spawnCrashing(spawns),
        // The manager records a crash's output before it schedules the restart.
        backendOutputLog: {
          persistFailure: () => Deferred.succeed(firstCrash, undefined).pipe(Effect.asVoid),
        },
        spec: {
          onStartupFailure: () => Effect.sync(() => void (reports += 1)),
        },
      });

      yield* instance.start;
      yield* Deferred.await(firstCrash);
      yield* Effect.yieldNow;
      assert.strictEqual(yield* Ref.get(spawns), 1);

      for (const [delayMs, spawned] of [
        [500, 2],
        [1_000, 3],
        [2_000, 4],
        [4_000, 5],
        [8_000, 6],
        [10_000, 7],
        [10_000, 8],
      ] as const) {
        yield* TestClock.adjust(Duration.millis(delayMs - 1));
        assert.strictEqual(yield* Ref.get(spawns), spawned - 1);
        yield* TestClock.adjust(Duration.millis(1));
        assert.strictEqual(yield* Ref.get(spawns), spawned);
      }

      // The third failed start and every one after it is reported.
      assert.strictEqual(reports, 6);
      const snapshot = yield* instance.snapshot;
      assert.isTrue(snapshot.desiredRunning);
      assert.isTrue(snapshot.restartScheduled);
      yield* instance.stop();
    }).pipe(Effect.scoped),
  );

  it.effect("reports a backend that keeps failing to start with the server output", () =>
    Effect.gen(function* () {
      const message = "Error: Cannot find module 'zod/v4' in /Users/René";
      let exitCount = 0;
      const firstExit = yield* Deferred.make<void>();
      const reports = yield* Queue.unbounded<{
        readonly exitCount: number;
        readonly failure: DesktopBackendManager.BackendStartupFailure;
      }>();
      const instance = yield* makeTestInstance({
        spawn: () =>
          Effect.succeed(
            makeProcess({
              // "é" split across chunks must not decode as U+FFFD, and the 4,000-char cut
              // lands inside the emoji's surrogate pair.
              stderr: Stream.make(
                new TextEncoder().encode(
                  `😀${"x".repeat(3_999 - message.length)}${message.slice(0, -1)}`,
                ),
                new Uint8Array([0xc3]),
                new Uint8Array([0xa9]),
              ),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
            }),
          ),
        backendOutputLog: {
          persistFailure: () => {
            exitCount += 1;
            return Deferred.succeed(firstExit, undefined).pipe(Effect.asVoid);
          },
        },
        spec: {
          onStartupFailure: (failure) =>
            Queue.offer(reports, { exitCount, failure }).pipe(Effect.asVoid),
        },
      });

      yield* instance.start;
      yield* Deferred.await(firstExit);
      yield* TestClock.adjust(Duration.minutes(1));
      const { exitCount: exitsWhenReported, failure } = yield* Queue.take(reports);
      assert.strictEqual(exitsWhenReported, 3);
      assert.strictEqual(failure.reason, "The server could not start (code=1).");
      assert.isTrue(failure.output.endsWith(message));
      assert.isTrue(failure.output.isWellFormed());
      yield* instance.stop();
    }).pipe(Effect.scoped),
  );

  it.effect("a wait for readiness outlasts reported startup failures", () =>
    Effect.gen(function* () {
      const spawns = yield* Ref.make(0);
      const firstCrash = yield* Deferred.make<void>();
      const running = yield* Queue.unbounded<Deferred.Deferred<ChildProcessSpawner.ExitCode>>();
      const instance = yield* makeTestInstance({
        spawn: () =>
          Effect.gen(function* () {
            const count = yield* Ref.updateAndGet(spawns, (spawned) => spawned + 1);
            if (count <= 3) {
              return makeProcess({ exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)) });
            }
            const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
            yield* Queue.offer(running, exit);
            return yield* spawnRunning({ exit, controlChannel: readyControlChannel });
          }),
        backendOutputLog: {
          persistFailure: () => Deferred.succeed(firstCrash, undefined).pipe(Effect.asVoid),
        },
      });

      yield* instance.start;
      const firstWait = yield* instance
        .waitForReady(DesktopBackendManager.BACKEND_READINESS_TIMEOUT)
        .pipe(Effect.forkChild);
      yield* Deferred.await(firstCrash);
      yield* TestClock.adjust(Duration.millis(1_500));
      assert.strictEqual(yield* Ref.get(spawns), 3);
      assert.isUndefined(firstWait.pollUnsafe());

      yield* TestClock.adjust(Duration.seconds(2));
      const config = yield* Fiber.join(firstWait);
      assert.strictEqual(config.httpBaseUrl.href, "http://127.0.0.1:3773/");
      assert.strictEqual((yield* instance.snapshot).restartAttempt, 0);

      // One crash after a ready run is not a startup failure, so waiting follows the restart.
      yield* Deferred.succeed(yield* Queue.take(running), ChildProcessSpawner.ExitCode(1));
      const waiting = yield* instance
        .waitForReady(DesktopBackendManager.BACKEND_READINESS_TIMEOUT)
        .pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.millis(499));
      assert.isUndefined(waiting.pollUnsafe());
      yield* TestClock.adjust(Duration.millis(1));
      assert.strictEqual((yield* Fiber.join(waiting)).httpBaseUrl.href, "http://127.0.0.1:3773/");
      assert.strictEqual(yield* Ref.get(spawns), 5);
      yield* instance.stop();
    }).pipe(Effect.scoped),
  );

  it.effect("reports child exit before waiting for trailing output to drain", () =>
    Effect.gen(function* () {
      const exitObserved = yield* Deferred.make<void>();
      const finishOutputDrain = yield* Deferred.make<void>();
      const layerSpawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            makeProcess({
              stdout: Stream.fromEffect(
                Deferred.await(finishOutputDrain).pipe(
                  Effect.as(new TextEncoder().encode("trailing output\n")),
                ),
              ),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
            }),
          ),
        ),
      );

      const runFiber = yield* DesktopBackendManager.runBackendProcess({
        ...baseConfig,
        onExitObserved: () => Deferred.succeed(exitObserved, void 0).pipe(Effect.asVoid),
      }).pipe(
        Effect.provide(Layer.mergeAll(layerSpawner, layerSilentHttpClient)),
        Effect.scoped,
        Effect.forkChild,
      );

      yield* Deferred.await(exitObserved);
      assert.isUndefined(runFiber.pollUnsafe());

      yield* Deferred.succeed(finishOutputDrain, void 0);
      assert.equal((yield* Fiber.join(runFiber)).code.pipe(Option.getOrUndefined), 1);
    }),
  );

  it.effect("stops the scoped process with output still pending", () =>
    Effect.gen(function* () {
      let startCount = 0;
      let closedCount = 0;
      const closed = yield* Deferred.make<void>();
      const teardownStarted = yield* Deferred.make<void>();
      const finishTeardown = yield* Deferred.make<void>();
      const startedPids = yield* Queue.unbounded<number>();
      const ready = yield* Deferred.make<void>();
      const backendReadyFlag = yield* Ref.make(false);
      let persistedFailureCount = 0;
      let discardedSessionCount = 0;

      const instance = yield* makeTestInstance({
        spawn: () =>
          Effect.gen(function* () {
            const scope = yield* Scope.Scope;
            startCount += 1;
            yield* Queue.offer(startedPids, 123);
            const close = Deferred.succeed(teardownStarted, undefined).pipe(
              Effect.andThen(Deferred.await(finishTeardown)),
              Effect.andThen(
                Effect.sync(() => {
                  closedCount += 1;
                }),
              ),
              Effect.andThen(Deferred.succeed(closed, void 0)),
              Effect.asVoid,
            );

            yield* Scope.addFinalizer(scope, close);

            return makeProcess({
              stdout: Stream.never,
              exitCode: Deferred.await(closed).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
              controlChannel: readyControlChannel,
            });
          }),
        spec: {
          onReady: () =>
            Ref.set(backendReadyFlag, true).pipe(
              Effect.andThen(Deferred.succeed(ready, void 0)),
              Effect.asVoid,
            ),
        },
        backendOutputLog: {
          persistFailure: () =>
            Effect.sync(() => {
              persistedFailureCount += 1;
            }),
          discardSession: Effect.sync(() => {
            discardedSessionCount += 1;
          }),
        },
      });

      yield* instance.start;
      assert.equal(yield* Queue.take(startedPids), 123);
      yield* Deferred.await(ready);
      assert.isTrue(yield* Ref.get(backendReadyFlag));

      const runningSnapshot = yield* instance.snapshot;
      assert.equal(runningSnapshot.ready, true);
      assert.deepEqual(runningSnapshot.activePid, Option.some(123));

      const stopFiber = yield* instance.stop().pipe(Effect.forkChild);
      yield* Deferred.await(teardownStarted).pipe(Effect.timeout("1 second"));
      assert.isFalse((yield* instance.snapshot).ready);
      yield* Deferred.succeed(finishTeardown, undefined);
      yield* Fiber.join(stopFiber).pipe(Effect.timeout("1 second"));
      assert.equal(startCount, 1);
      assert.equal(closedCount, 1);
      assert.equal(persistedFailureCount, 0);
      assert.equal(discardedSessionCount, 1);

      const stoppedSnapshot = yield* instance.snapshot;
      assert.equal(stoppedSnapshot.desiredRunning, false);
      assert.equal(stoppedSnapshot.ready, false);
      assert.equal(Option.isNone(stoppedSnapshot.activePid), true);
    }),
  );

  it.effect("restarts when start is requested during stop teardown", () =>
    Effect.gen(function* () {
      const starts = yield* Queue.unbounded<number>();
      const teardownStarted = yield* Deferred.make<void>();
      const finishTeardown = yield* Deferred.make<void>();
      let startCount = 0;

      const instance = yield* makeTestInstance({
        spawn: () =>
          Effect.gen(function* () {
            const scope = yield* Scope.Scope;
            const closed = yield* Deferred.make<void>();
            startCount += 1;
            yield* Queue.offer(starts, startCount);
            if (startCount === 1) {
              yield* Scope.addFinalizer(
                scope,
                Deferred.succeed(teardownStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(finishTeardown)),
                  Effect.andThen(Deferred.succeed(closed, undefined)),
                  Effect.asVoid,
                ),
              );
            } else {
              yield* Scope.addFinalizer(
                scope,
                Deferred.succeed(closed, undefined).pipe(Effect.asVoid),
              );
            }
            return makeProcess({
              exitCode: Deferred.await(closed).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
            });
          }),
      });

      yield* instance.start;
      assert.equal(yield* Queue.take(starts), 1);

      const stopFiber = yield* instance.stop().pipe(Effect.forkChild);
      yield* Deferred.await(teardownStarted).pipe(Effect.timeout("1 second"));
      yield* instance.start;
      assert.equal((yield* instance.snapshot).desiredRunning, true);

      yield* Deferred.succeed(finishTeardown, undefined);
      yield* Fiber.join(stopFiber).pipe(Effect.timeout("1 second"));
      yield* TestClock.adjust(Duration.millis(500));

      assert.equal(yield* Queue.take(starts).pipe(Effect.timeout("1 second")), 2);
      const restarted = yield* instance.snapshot;
      assert.equal(restarted.desiredRunning, true);
      assert.deepEqual(restarted.activePid, Option.some(123));
    }),
  );

  it.effect("waits out a slow startup and reports one that never becomes ready", () =>
    Effect.gen(function* () {
      const reports = yield* Queue.unbounded<string>();
      const startupFailures = yield* Queue.unbounded<DesktopBackendManager.BackendStartupFailure>();
      const outputProcessed = yield* Queue.unbounded<void>();
      const startInstance = (
        status: Ref.Ref<number>,
        onReady?: Effect.Effect<void>,
        stdout: string | Stream.Stream<Uint8Array> = "",
      ) =>
        makeTestInstance({
          config: { ...baseConfig, bootstrap: bootstrapWithoutControl },
          spawn: () =>
            Effect.succeed(
              makeProcess({
                exitCode: Effect.never,
                stdout:
                  typeof stdout === "string"
                    ? Stream.make(new TextEncoder().encode(stdout))
                    : stdout,
              }),
            ),
          httpClient: Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Ref.get(status).pipe(
                Effect.map((code) =>
                  HttpClientResponse.fromWeb(
                    request,
                    new Response("proof-for-abc", { status: code }),
                  ),
                ),
              ),
            ),
          ),
          backendOutputLog: {
            writeOutputChunk: () => Queue.offer(outputProcessed, undefined).pipe(Effect.asVoid),
            persistFailureSnapshot: ({ details }) =>
              Queue.offer(reports, details).pipe(Effect.asVoid),
          },
          spec: {
            ...(onReady ? { onReady: () => onReady } : {}),
            onStartupFailure: (failure) =>
              Queue.offer(startupFailures, failure).pipe(Effect.asVoid),
          },
        }).pipe(Effect.tap((instance) => instance.start));

      const slowStatus = yield* Ref.make(503);
      const ready = yield* Deferred.make<void>();
      yield* startInstance(slowStatus, Deferred.succeed(ready, undefined).pipe(Effect.asVoid));
      yield* Queue.take(outputProcessed);
      yield* TestClock.adjust(Duration.seconds(66));
      yield* Ref.set(slowStatus, 200);
      yield* TestClock.adjust(Duration.millis(100));
      yield* Deferred.await(ready);
      assert.isTrue(Option.isNone(yield* Queue.poll(reports)));

      const migratingStatus = yield* Ref.make(503);
      const migrated = yield* Deferred.make<void>();
      const output = yield* Queue.unbounded<Uint8Array>();
      const writeOutput = (text: string) =>
        Queue.offer(output, new TextEncoder().encode(text)).pipe(
          Effect.andThen(Queue.take(outputProcessed)),
        );
      yield* startInstance(
        migratingStatus,
        Deferred.succeed(migrated, undefined).pipe(Effect.asVoid),
        Stream.fromQueue(output),
      );
      yield* writeOutput(`INFO ${DATABASE_MIGRATIONS_STARTED_MESSAGE}\n`);
      yield* TestClock.adjust(Duration.minutes(3));
      assert.isTrue(Option.isNone(yield* Queue.poll(reports)));
      yield* writeOutput(
        // Enough progress lines that the start line scrolls out of the output tail.
        `INFO ${DATABASE_MIGRATIONS_STARTED_MESSAGE}\n` +
          Array.from(
            { length: 80 },
            (_, index) =>
              `INFO ${DATABASE_MIGRATION_PROGRESS_MESSAGE} (${index + 1} of 80)\n  migration: ${index}_Migration\n  progress: ${index + 1} of 80\n`,
          ).join(""),
      );
      yield* TestClock.adjust(Duration.minutes(10));
      assert.isTrue(Option.isNone(yield* Queue.poll(reports)));
      const noise = "unrelated backend output\n".repeat(400);
      yield* writeOutput(noise);
      yield* writeOutput(noise);
      yield* TestClock.adjust(Duration.minutes(3));
      assert.isTrue(Option.isNone(yield* Queue.poll(reports)));
      yield* Ref.set(migratingStatus, 200);
      yield* TestClock.adjust(Duration.millis(100));
      yield* Deferred.await(migrated);

      yield* startInstance(
        yield* Ref.make(503),
        undefined,
        `${DATABASE_MIGRATIONS_STARTED_MESSAGE}\n${DATABASE_MIGRATIONS_FINISHED_MESSAGE}\n`,
      );
      yield* TestClock.adjust(Duration.seconds(179));
      assert.isTrue(Option.isNone(yield* Queue.poll(reports)));
      assert.isTrue(Option.isNone(yield* Queue.poll(startupFailures)));
      yield* TestClock.adjust(Duration.seconds(1));
      assert.equal(
        yield* Queue.take(reports),
        "Timed out after 180000ms waiting for the desktop backend at http://127.0.0.1:3773/ to become ready.",
      );
      assert.strictEqual(
        (yield* Queue.take(startupFailures)).reason,
        "The server started but did not become ready in time.",
      );
    }),
  );

  it.effect("the quit stop keeps waiting for a backend that outlasts its deadline", () =>
    Effect.gen(function* () {
      const spawned = yield* Deferred.make<void>();
      const teardownStarted = yield* Deferred.make<void>();
      const teardownFinished = yield* Deferred.make<void>();
      const instance = yield* makeTestInstance({
        spawn: () =>
          Effect.gen(function* () {
            const scope = yield* Scope.Scope;
            yield* Deferred.succeed(spawned, undefined);
            yield* Scope.addFinalizer(
              scope,
              Deferred.succeed(teardownStarted, undefined).pipe(
                Effect.andThen(Effect.sleep(Duration.seconds(10))),
                Effect.andThen(Deferred.succeed(teardownFinished, undefined)),
                Effect.asVoid,
              ),
            );
            return makeProcess({
              exitCode: Deferred.await(teardownFinished).pipe(
                Effect.as(ChildProcessSpawner.ExitCode(0)),
              ),
            });
          }),
      });
      yield* instance.start;
      yield* Deferred.await(spawned);

      // App quit and the updater stop the backend with this deadline.
      const quitDone = yield* Deferred.make<void>();
      const quitFiber = yield* instance
        .stop({ timeout: DesktopBackendConfiguration.BACKEND_QUIT_STOP_TIMEOUT })
        .pipe(Effect.andThen(Deferred.succeed(quitDone, undefined)), Effect.forkChild);

      yield* Deferred.await(teardownStarted);
      // Past the quit deadline, quit must still wait for the backend to exit.
      yield* TestClock.adjust(Duration.seconds(9));
      assert.isFalse(yield* Deferred.isDone(quitDone));

      yield* TestClock.adjust(Duration.seconds(1));
      yield* Fiber.join(quitFiber);
      assert.isTrue(yield* Deferred.isDone(teardownFinished));
    }),
  );
});
