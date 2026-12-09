import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DESKTOP_UPDATE_INSTALL_RECORD_FILE } from "@starter/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vitest";

vi.mock("electron", () => ({}));

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopBackendManager from "../backend/DesktopBackendManager.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";

type UpdaterListeners = {
  -readonly [
    K in keyof ElectronUpdater.ElectronUpdaterEvents
  ]?: ElectronUpdater.ElectronUpdaterEvents[K];
};

interface HarnessOptions {
  readonly platform?: NodeJS.Platform;
  readonly packageType?: string;
  /** Release builds carry the feed in app-update.yml; unsigned macOS builds ship without it. */
  readonly appUpdateYml?: boolean;
  readonly env?: Readonly<Record<string, string>>;
  readonly installRecord?: string;
  readonly checkForUpdates?: Effect.Effect<
    void,
    ElectronUpdater.ElectronUpdaterCheckForUpdatesError
  >;
  readonly quitAndInstall?: Effect.Effect<void, ElectronUpdater.ElectronUpdaterQuitAndInstallError>;
}

const APP_VERSION = "1.2.3";

type HarnessServices =
  | DesktopUpdates.DesktopUpdates
  | DesktopState.DesktopState
  | FileSystem.FileSystem
  | Path.Path
  | Scope.Scope;

/**
 * Runs `body` against the real update service, a temporary state directory, and controllable
 * updater, backend, power monitor and window seams.
 */
const withHarness = <A, E>(
  options: HarnessOptions,
  body: (harness: {
    readonly emit: <K extends keyof ElectronUpdater.ElectronUpdaterEvents>(
      eventName: K,
      ...args: Parameters<ElectronUpdater.ElectronUpdaterEvents[K]>
    ) => void;
    readonly resume: () => void;
    readonly checkCount: () => number;
    readonly steps: ReadonlyArray<string>;
    readonly stateDir: string;
  }) => Effect.Effect<A, E, HarnessServices>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const resourcesPath = path.join(root, "resources");
    const config = DesktopConfig.layerTest({
      ...options.env,
      STARTER_HOME: path.join(root, "home"),
    });
    const environment = DesktopEnvironment.layer({
      dirname: path.join(root, "app", "dist-electron"),
      homeDirectory: root,
      platform: options.platform ?? "darwin",
      appVersion: APP_VERSION,
      appPath: path.join(root, "app"),
      isPackaged: true,
      resourcesPath,
      electronVersion: "45.0.0",
    }).pipe(Layer.provide(config));
    const { stateDir } = yield* DesktopEnvironment.DesktopEnvironment.pipe(
      Effect.provide(environment),
    );

    yield* fs.makeDirectory(resourcesPath, { recursive: true });
    if (options.appUpdateYml ?? true) {
      yield* fs.writeFileString(path.join(resourcesPath, "app-update.yml"), "provider: github\n");
    }
    if (options.packageType !== undefined) {
      yield* fs.writeFileString(path.join(resourcesPath, "package-type"), options.packageType);
    }
    if (options.installRecord !== undefined) {
      yield* fs.makeDirectory(path.join(stateDir, "runtime"), { recursive: true });
      yield* fs.writeFileString(
        path.join(stateDir, "runtime", DESKTOP_UPDATE_INSTALL_RECORD_FILE),
        options.installRecord,
      );
    }

    const listeners: UpdaterListeners = {};
    let resumeListener: (() => void) | undefined;
    let checks = 0;
    const steps: Array<string> = [];

    const electronUpdater = Layer.mock(ElectronUpdater.ElectronUpdater, {
      setFeedURL: () => Effect.void,
      setAutoDownload: () => Effect.void,
      setAutoInstallOnAppQuit: () => Effect.void,
      setAllowPrerelease: () => Effect.void,
      setAllowDowngrade: () => Effect.void,
      checkForUpdates: Effect.sync(() => {
        checks += 1;
      }).pipe(Effect.andThen(options.checkForUpdates ?? Effect.void)),
      downloadUpdate: Effect.void,
      quitAndInstall: () =>
        Effect.sync(() => void steps.push("quitAndInstall")).pipe(
          Effect.andThen(options.quitAndInstall ?? Effect.void),
        ),
      on: (eventName, listener) =>
        Effect.sync(() => {
          listeners[eventName] = listener;
        }),
    });
    const backend = Layer.mock(DesktopBackendManager.DesktopBackendManager, {
      start: Effect.sync(() => void steps.push("backend.start")),
      stop: () => Effect.sync(() => void steps.push("backend.stop")),
      snapshot: Effect.succeed({
        desiredRunning: true,
        ready: true,
        activePid: Option.some(4242),
        restartAttempt: 0,
        restartScheduled: false,
      }),
    });
    const powerMonitor = Layer.mock(ElectronPowerMonitor.ElectronPowerMonitor, {
      on: (_eventName, listener) =>
        Effect.sync(() => {
          resumeListener = listener;
        }),
    });
    const electronWindow = Layer.mock(ElectronWindow.ElectronWindow, {
      sendAll: () => Effect.void,
    });
    const layer = DesktopUpdates.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          electronUpdater,
          backend,
          powerMonitor,
          electronWindow,
          DesktopState.layer,
          environment,
        ),
      ),
      // DesktopUpdates reads DesktopConfig itself, so the provider stays in its context too.
      Layer.provideMerge(config),
    );

    const emit = <K extends keyof ElectronUpdater.ElectronUpdaterEvents>(
      eventName: K,
      ...args: Parameters<ElectronUpdater.ElectronUpdaterEvents[K]>
    ) => {
      const listener = listeners[eventName];
      assert.isDefined(listener, `no ${eventName} listener`);
      Reflect.apply(listener, undefined, args);
    };

    return yield* body({
      emit,
      resume: () => resumeListener?.(),
      checkCount: () => checks,
      steps,
      stateDir,
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const flushCallbacks = Effect.yieldNow;

describe("DesktopUpdates", () => {
  it.effect("updates Linux .deb installs and leaves other non-AppImage installs off", () =>
    Effect.gen(function* () {
      const linuxState = (packageType: string | undefined) =>
        withHarness(
          { platform: "linux", ...(packageType === undefined ? {} : { packageType }) },
          () =>
            Effect.gen(function* () {
              const updates = yield* DesktopUpdates.DesktopUpdates;
              yield* updates.configure;
              return (yield* updates.getState).status;
            }),
        );

      assert.strictEqual(yield* linuxState("deb\n"), "idle");
      assert.strictEqual(yield* linuxState(undefined), "disabled");
    }),
  );

  it.effect("checks shortly after startup, every hour, and after a wake", () =>
    withHarness({}, (harness) =>
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        yield* TestClock.adjust("15 seconds");
        assert.strictEqual(harness.checkCount(), 1);

        yield* TestClock.adjust("59 minutes");
        assert.strictEqual(harness.checkCount(), 1);

        yield* TestClock.adjust("1 minute");
        assert.strictEqual(harness.checkCount(), 2);

        harness.resume();
        yield* TestClock.adjust("15 seconds");
        assert.strictEqual(harness.checkCount(), 3);
      }),
    ),
  );

  it.effect("keeps an offered update and retries once when a poll fails", () => {
    let online = true;
    return withHarness(
      {
        checkForUpdates: Effect.suspend(() =>
          online
            ? Effect.void
            : Effect.fail(
                new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
                  cause: new Error("net::ERR_INTERNET_DISCONNECTED"),
                }),
              ),
        ),
      },
      (harness) =>
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          harness.emit("update-available", { version: "1.2.4" });
          yield* flushCallbacks;

          online = false;
          yield* TestClock.adjust("15 seconds");
          assert.strictEqual(harness.checkCount(), 1);
          const afterFailure = yield* updates.getState;
          assert.strictEqual(afterFailure.status, "available");
          assert.strictEqual(afterFailure.availableVersion, "1.2.4");

          yield* TestClock.adjust("2 minutes");
          assert.strictEqual(harness.checkCount(), 2);

          yield* TestClock.adjust("2 minutes");
          assert.strictEqual(harness.checkCount(), 2, "a failed retry waits for the next poll");
        }),
    );
  });

  it.effect("never offers a prerelease build from the feed", () =>
    withHarness({}, (harness) =>
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        harness.emit("update-available", { version: "1.3.0-beta.1" });
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.strictEqual(state.status, "up-to-date");
        assert.isNull(state.availableVersion);
      }),
    ),
  );

  it.effect("leaves an unsigned macOS build without automatic updates", () =>
    withHarness(
      { platform: "darwin", appUpdateYml: false, env: { STARTER_DESKTOP_MOCK_UPDATES: "1" } },
      (harness) =>
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          const state = yield* updates.getState;
          assert.isFalse(state.enabled);
          assert.strictEqual(state.status, "disabled");
          assert.strictEqual(
            state.message,
            "Automatic updates on macOS require a signed release build.",
          );

          yield* TestClock.adjust("1 hour");
          assert.strictEqual((yield* updates.check("menu")).status, "disabled");
          assert.strictEqual(harness.checkCount(), 0);
        }),
    ),
  );

  it.effect("stops the backend and records the install before the installer runs", () =>
    withHarness({}, (harness) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const updates = yield* DesktopUpdates.DesktopUpdates;
        const desktopState = yield* DesktopState.DesktopState;
        yield* updates.configure;
        harness.emit("update-available", { version: "1.2.4" });
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        yield* updates.install;

        assert.deepStrictEqual(harness.steps, ["backend.stop", "quitAndInstall"]);
        assert.isTrue(yield* Ref.get(desktopState.quitting));
        const record = yield* fs.readFileString(
          path.join(harness.stateDir, "runtime", DESKTOP_UPDATE_INSTALL_RECORD_FILE),
        );
        assert.deepStrictEqual(JSON.parse(record), {
          fromVersion: APP_VERSION,
          targetVersion: "1.2.4",
        });
      }),
    ),
  );

  it.effect("restarts the backend and keeps the download retryable when the installer fails", () =>
    withHarness(
      {
        quitAndInstall: Effect.fail(
          new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
            isSilent: true,
            isForceRunAfter: true,
            cause: new Error("installer missing"),
          }),
        ),
      },
      (harness) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const updates = yield* DesktopUpdates.DesktopUpdates;
          const desktopState = yield* DesktopState.DesktopState;
          yield* updates.configure;
          harness.emit("update-available", { version: "1.2.4" });
          harness.emit("update-downloaded", { version: "1.2.4" });
          yield* flushCallbacks;

          const state = yield* updates.install;

          assert.deepStrictEqual(harness.steps, [
            "backend.stop",
            "quitAndInstall",
            "backend.start",
          ]);
          assert.isFalse(yield* Ref.get(desktopState.quitting));
          assert.strictEqual(state.status, "downloaded");
          assert.strictEqual(state.errorContext, "install");
          assert.isTrue(state.canRetry);
          assert.isFalse(
            yield* fs.exists(
              path.join(harness.stateDir, "runtime", DESKTOP_UPDATE_INSTALL_RECORD_FILE),
            ),
          );
        }),
    ),
  );

  it.effect("reports an install that did not apply after the relaunch", () =>
    withHarness(
      { installRecord: JSON.stringify({ fromVersion: APP_VERSION, targetVersion: "1.2.4" }) },
      () =>
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          assert.strictEqual(
            (yield* updates.getState).message,
            "The update to 1.2.4 did not install.",
          );
        }),
    ),
  );
});
