import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@starter/shared/HostProcess";
import * as NetService from "@starter/shared/Net";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  createDevRunnerEnv,
  resolveModePortOffsets,
  resolveOffset,
  runDevRunner,
  type DevRunnerInput,
} from "./dev-runner.ts";

const allPortsFree = () => Effect.succeed(true);

const netServiceLayer = (isTaken: (port: number, host: string) => boolean = () => false) =>
  Layer.succeed(NetService.NetService, {
    canListenOnHost: (port, host) => Effect.succeed(!isTaken(port, host)),
    probeListenOnHost: (port, host) => Effect.succeed(!isTaken(port, host)),
    isPortAvailableOnLoopback: () => Effect.succeed(true),
    hasListenerOnHost: () => Effect.succeed(false),
    reserveLoopbackPort: () => Effect.succeed(49_152),
    findAvailablePort: (port) => Effect.succeed(port),
  });

interface SpawnedCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, unknown>> | undefined;
  readonly detached: boolean | undefined;
}

const recordingSpawner = (spawned: Array<SpawnedCommand>) =>
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      if (ChildProcess.isStandardCommand(command)) {
        spawned.push({
          command: command.command,
          args: command.args.map(String),
          env: command.options.env,
          detached: command.options.detached,
        });
      }
      const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(0));
      return Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode,
          exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited" as const, code })),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      );
    }),
  );

const envInput = {
  baseEnv: {},
  serverOffset: 0,
  webOffset: 0,
  homeDir: undefined,
  browser: true,
  host: undefined,
  port: undefined,
} as const;

const runInput: DevRunnerInput = {
  mode: "dev",
  homeDir: undefined,
  browser: true,
  host: undefined,
  port: undefined,
  dryRun: false,
  runArgs: [],
};

const runWith = (input: {
  readonly run: Partial<DevRunnerInput>;
  readonly cwd: string;
  readonly ambientEnv?: NodeJS.ProcessEnv;
  readonly config?: Record<string, string>;
  readonly isPortTaken?: (port: number, host: string) => boolean;
}) =>
  Effect.gen(function* () {
    const spawned: Array<SpawnedCommand> = [];
    yield* runDevRunner({ ...runInput, ...input.run }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: input.config ?? {} })),
          netServiceLayer(input.isPortTaken),
          recordingSpawner(spawned),
        ),
      ),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.WorkingDirectory, input.cwd),
      Effect.provideService(HostProcess.HomeDirectory, "/home/dev"),
      Effect.provideService(HostProcess.Environment, input.ambientEnv ?? {}),
      Effect.scoped,
    );
    return spawned;
  });

const makeWorktree = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "starter-dev-runner-" });
  yield* fs.writeFileString(path.join(root, ".git"), "gitdir: /elsewhere/.git/worktrees/feature\n");
  return root;
});

const makePlainDirectory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped({ prefix: "starter-dev-runner-" });
});

it.layer(NodeServices.layer)("dev-runner", (it) => {
  describe("resolveOffset", () => {
    it.effect("prefers STARTER_PORT_OFFSET, then STARTER_DEV_INSTANCE, then the worktree", () =>
      Effect.gen(function* () {
        const explicit = yield* resolveOffset({
          portOffset: 7,
          devInstance: "12",
          worktreePath: "/work/tree",
        });
        const numericInstance = yield* resolveOffset({
          portOffset: undefined,
          devInstance: "12",
          worktreePath: "/work/tree",
        });
        const none = yield* resolveOffset({
          portOffset: undefined,
          devInstance: undefined,
          worktreePath: undefined,
        });

        assert.equal(explicit.offset, 7);
        assert.equal(numericInstance.offset, 12);
        assert.equal(none.offset, 0);
      }),
    );

    it.effect("gives each worktree a stable non-zero offset", () =>
      Effect.gen(function* () {
        const resolve = (worktreePath: string) =>
          resolveOffset({ portOffset: undefined, devInstance: undefined, worktreePath }).pipe(
            Effect.map((result) => result.offset),
          );

        const first = yield* resolve("/work/feature-a");
        assert.equal(yield* resolve("/work/feature-a"), first);
        assert.isAtLeast(first, 1);
        assert.isAtMost(first, 3000);
      }),
    );

    it.effect("rejects a negative STARTER_PORT_OFFSET", () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          resolveOffset({ portOffset: -1, devInstance: undefined, worktreePath: undefined }),
        );
        assert.equal(error._tag, "DevRunnerInvalidPortOffsetError");
      }),
    );
  });

  describe("resolveModePortOffsets", () => {
    it.effect("moves the server and web ports together when either is taken", () =>
      Effect.gen(function* () {
        const taken = new Set([13773, 5734]);
        const offsets = yield* resolveModePortOffsets(
          { mode: "dev", startOffset: 0, hasExplicitServerPort: false },
          (port) => Effect.succeed(!taken.has(port)),
        );

        assert.deepStrictEqual(offsets, { serverOffset: 2, webOffset: 2 });
      }),
    );

    it.effect("skips web ports that browsers refuse to connect to", () =>
      Effect.gen(function* () {
        // 5733 + 267 = 6000, an X11 port on the fetch block list.
        const offsets = yield* resolveModePortOffsets(
          { mode: "dev:web", startOffset: 267, hasExplicitServerPort: false },
          allPortsFree,
        );

        assert.equal(offsets.webOffset, 268);
      }),
    );

    it.effect("treats a port taken only on ::1 as taken", () =>
      Effect.gen(function* () {
        const [spawned] = yield* runWith({
          run: { mode: "dev:web" },
          cwd: yield* makePlainDirectory,
          isPortTaken: (port, host) => port === 5733 && host === "::1",
        });

        assert.equal(spawned?.env?.PORT, "5734");
      }).pipe(Effect.scoped),
    );
  });

  describe("createDevRunnerEnv", () => {
    it.effect("wires single-origin browser dev in dev mode", () =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          ...envInput,
          mode: "dev",
          baseEnv: { STARTER_DEV_WEB_HOST: "::1", STARTER_HOST: "0.0.0.0" },
          browser: false,
        });

        assert.equal(env.STARTER_PORT, "13773");
        assert.equal(env.PORT, "5733");
        assert.equal(env.VITE_DEV_SERVER_URL, "http://127.0.0.1:5733");
        assert.equal(env.STARTER_DEV_WEB_HOST, "127.0.0.1");
        assert.equal(env.STARTER_SINGLE_ORIGIN_DEV, "1");
        assert.equal(env.STARTER_MODE, "web");
        assert.equal(env.STARTER_NO_BROWSER, "1");
        assert.equal(env.STARTER_HOST, undefined);
      }),
    );

    it.effect("gives the desktop app the server port and dev URL it requires", () =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          ...envInput,
          mode: "dev:desktop",
          baseEnv: { STARTER_SINGLE_ORIGIN_DEV: "1", STARTER_MODE: "web" },
          serverOffset: 4,
          webOffset: 4,
          host: "0.0.0.0",
        });

        assert.equal(env.STARTER_PORT, "13777");
        assert.equal(env.VITE_DEV_SERVER_URL, "http://127.0.0.1:5737");
        assert.equal(env.STARTER_SINGLE_ORIGIN_DEV, undefined);
        assert.equal(env.STARTER_MODE, undefined);
        assert.equal(env.STARTER_HOST, undefined);
      }),
    );

    it.effect("expands a home-relative --home-dir and leaves the live home implicit", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const homeFor = (homeDir: string) =>
          createDevRunnerEnv({ ...envInput, mode: "dev", homeDir }).pipe(
            Effect.provideService(HostProcess.HomeDirectory, "/home/dev"),
            Effect.map((env) => env.STARTER_HOME),
          );

        assert.equal(yield* homeFor("~/starter-dev"), path.join("/home/dev", "starter-dev"));
        assert.equal(yield* homeFor("/tmp/starter-dev"), "/tmp/starter-dev");
        // An explicit live home would put dev state in the installed app's userdata.
        assert.equal(yield* homeFor("~/.electron-effect-starter"), undefined);
      }),
    );
  });

  describe("runDevRunner", () => {
    it.effect("resolves everything but starts nothing with --dry-run", () =>
      Effect.gen(function* () {
        const spawned = yield* runWith({
          run: { mode: "dev:desktop", dryRun: true },
          cwd: yield* makePlainDirectory,
        });

        assert.deepStrictEqual(spawned, []);
      }).pipe(Effect.scoped),
    );

    it.effect("starts the server and web dev scripts in their own process group", () =>
      Effect.gen(function* () {
        const [spawned] = yield* runWith({
          run: { mode: "dev", runArgs: ["--inspect"] },
          cwd: yield* makePlainDirectory,
          config: { STARTER_PORT_OFFSET: "3" },
        });

        assert.equal(spawned?.command, "pnpm");
        assert.deepStrictEqual(spawned?.args, [
          "--parallel",
          "--filter=@starter/server",
          "--filter=@starter/web",
          "run",
          "dev",
          "--inspect",
        ]);
        assert.equal(spawned?.detached, true);
        assert.equal(spawned?.env?.STARTER_PORT, "13776");
        assert.equal(spawned?.env?.PORT, "5736");
      }).pipe(Effect.scoped),
    );

    it.effect("keeps a worktree's dev state in its .data over an ambient STARTER_HOME", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const root = yield* makeWorktree;
        const [spawned] = yield* runWith({
          run: { mode: "dev:server" },
          cwd: root,
          ambientEnv: { STARTER_HOME: "/home/dev/shared-home" },
        });

        assert.equal(spawned?.env?.STARTER_HOME, path.join(root, ".data"));
      }).pipe(Effect.scoped),
    );

    it.effect("rejects a --host that the dev proxy cannot reach over loopback", () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          runWith({ run: { mode: "dev", host: "192.168.1.20" }, cwd: yield* makePlainDirectory }),
        );

        assert.equal(error._tag, "DevRunnerHostNotProxiableError");
      }).pipe(Effect.scoped),
    );
  });
});
