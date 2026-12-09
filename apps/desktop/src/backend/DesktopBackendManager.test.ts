import { assert, describe, it } from "@effect/vitest";
import { DesktopBackendBootstrap, SERVER_EXIT_CODE_STATE_DIR_OWNED } from "@starter/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { vi } from "vitest";

vi.mock("electron", () => ({}));

import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopBackendManager from "./DesktopBackendManager.ts";

const CONTROL_FD = 4;

const bootstrap = Schema.decodeSync(DesktopBackendBootstrap)({
  port: 3773,
  host: "127.0.0.1",
  desktopBootstrapToken: "token",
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

/** A child that runs until it is killed or `exit` completes. */
const makeProcess = (input: {
  readonly exit: Deferred.Deferred<ChildProcessSpawner.ExitCode>;
  readonly controlChannel?: Stream.Stream<Uint8Array>;
}) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    exitCode: Deferred.await(input.exit),
    exitStatus: Deferred.await(input.exit).pipe(Effect.map((code) => ({ _tag: "Exited", code }))),
    isRunning: Deferred.isDone(input.exit).pipe(Effect.map((done) => !done)),
    kill: () => Deferred.succeed(input.exit, ChildProcessSpawner.ExitCode(0)).pipe(Effect.asVoid),
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: (fd) =>
      fd === CONTROL_FD ? (input.controlChannel ?? Stream.empty) : Stream.empty,
    unref: Effect.succeed(Effect.void),
  });

/** Spawns a running child that, like a real one, ends when its spawn scope closes. */
const spawnRunning = (input: Parameters<typeof makeProcess>[0]) =>
  Effect.acquireRelease(Effect.succeed(makeProcess(input)), () =>
    Deferred.succeed(input.exit, ChildProcessSpawner.ExitCode(0)),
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
  readonly persistFailure?: Effect.Effect<void>;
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
          persistFailure: () => input.persistFailure ?? Effect.void,
          discardSession: Effect.void,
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
          Effect.gen(function* () {
            spawns += 1;
            const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
            yield* Deferred.succeed(
              exit,
              ChildProcessSpawner.ExitCode(SERVER_EXIT_CODE_STATE_DIR_OWNED),
            );
            return makeProcess({ exit });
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

  it.effect("gives up on a backend that keeps crashing until asked to retry", () =>
    Effect.gen(function* () {
      const spawns = yield* Ref.make(0);
      const firstCrash = yield* Deferred.make<void>();
      const failure = yield* Deferred.make<DesktopBackendManager.BackendStartupFailure>();
      const instance = yield* makeTestInstance({
        spawn: () =>
          Effect.gen(function* () {
            yield* Ref.update(spawns, (count) => count + 1);
            const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
            yield* Deferred.succeed(exit, ChildProcessSpawner.ExitCode(1));
            return makeProcess({ exit });
          }),
        // The manager records a crash's output before it schedules the restart.
        persistFailure: Deferred.succeed(firstCrash, undefined).pipe(Effect.asVoid),
        spec: {
          onStartupFailure: (startupFailure) =>
            Deferred.succeed(failure, startupFailure).pipe(Effect.asVoid),
        },
      });

      yield* instance.start;
      const waiting = yield* instance
        .waitForReady(Duration.minutes(5))
        .pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(firstCrash);
      yield* Effect.yieldNow;
      assert.isTrue((yield* instance.snapshot).restartScheduled);
      assert.strictEqual(yield* Ref.get(spawns), 1);

      yield* TestClock.adjust(Duration.millis(500));
      assert.strictEqual(yield* Ref.get(spawns), 2);
      yield* TestClock.adjust(Duration.millis(999));
      assert.strictEqual(yield* Ref.get(spawns), 2);
      yield* TestClock.adjust(Duration.millis(1));
      assert.strictEqual(yield* Ref.get(spawns), 3);
      yield* TestClock.adjust(Duration.seconds(2));
      assert.strictEqual(yield* Ref.get(spawns), 4);

      const reported = yield* Deferred.await(failure);
      const notReady = yield* Fiber.join(waiting);
      assert.strictEqual(notReady.reason, "startup-failed");
      assert.strictEqual(notReady.detail, reported.reason);
      const snapshot = yield* instance.snapshot;
      assert.isFalse(snapshot.desiredRunning);
      assert.isFalse(snapshot.restartScheduled);

      yield* TestClock.adjust(Duration.minutes(1));
      assert.strictEqual(yield* Ref.get(spawns), 4);

      yield* instance.retryFailedStartup;
      yield* Effect.yieldNow;
      assert.strictEqual(yield* Ref.get(spawns), 5);
      yield* instance.stop();
    }).pipe(Effect.scoped),
  );
});
