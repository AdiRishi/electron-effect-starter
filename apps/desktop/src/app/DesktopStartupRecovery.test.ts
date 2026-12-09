import type { DesktopUpdateState } from "@starter/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import { createInitialDesktopUpdateState } from "../updates/updateMachine.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { listen, resolveStartupRecoveryOffer } from "./DesktopStartupRecovery.ts";
import * as DesktopState from "./DesktopState.ts";

const APP_UPDATE_YML_PATH = "/task/resources/app-update.yml";

const notFound = (path: string) =>
  Effect.fail(
    PlatformError.systemError({
      _tag: "NotFound",
      module: "FileSystem",
      method: "readFileString",
      pathOrDescriptor: path,
    }),
  );

const updateState = (patch: Partial<DesktopUpdateState>): DesktopUpdateState => ({
  ...createInitialDesktopUpdateState("0.1.3"),
  enabled: true,
  ...patch,
});

const failing = {
  _tag: "Failing",
  reason: "Server failed before readiness",
  output: "Failure details",
} as const;

const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
  displayName: "Starter",
  appVersion: "0.1.3",
  stateDir: "/task/state",
  logDir: "/task/logs",
  appUpdateYmlPath: APP_UPDATE_YML_PATH,
  path: { join: (...parts: string[]) => parts.join("/") },
} as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);

const layerTheme = Layer.succeed(ElectronTheme.ElectronTheme, {
  shouldUseDarkColors: Effect.succeed(false),
} as ElectronTheme.ElectronTheme["Service"]);

/** A recovery window that records its pages and hands back its navigation listener. */
function makeRecoveryWindow() {
  const loaded: string[] = [];
  const shown = Promise.withResolvers<void>();
  let navigate: ((event: { preventDefault: () => void }, url: string) => void) | undefined;
  const window = {
    isDestroyed: () => false,
    loadURL: (url: string) => {
      loaded.push(decodeURIComponent(url));
      return Promise.resolve();
    },
    once: () => {},
    webContents: {
      setWindowOpenHandler: () => {},
      on: (_event: string, listener: typeof navigate) => {
        navigate = listener;
        shown.resolve();
      },
    },
  } as unknown as Electron.BrowserWindow;
  const click = (action: string) => {
    expect(navigate).toBeDefined();
    navigate!({ preventDefault: () => {} }, `https://startup-recovery.invalid/${action}`);
  };
  return { window, loaded, shown: Effect.promise(() => shown.promise), click };
}

describe("resolveStartupRecoveryOffer", () => {
  it("offers a newer version before going back", () => {
    expect(
      resolveStartupRecoveryOffer(
        updateState({ status: "available", availableVersion: "0.1.4" }),
        "0.1.2",
      ),
    ).toEqual({ _tag: "Update", version: "0.1.4" });
  });

  it("offers the last version that started when no update exists", () => {
    expect(resolveStartupRecoveryOffer(updateState({ status: "up-to-date" }), "0.1.2")).toEqual({
      _tag: "Reinstall",
      version: "0.1.2",
    });
  });

  it("does not offer an update that already failed to apply here", () => {
    expect(
      resolveStartupRecoveryOffer(
        updateState({
          status: "available",
          availableVersion: "0.1.4",
          notAppliedVersion: "0.1.4",
        }),
        "0.1.2",
      ),
    ).toEqual({ _tag: "Reinstall", version: "0.1.2" });
  });
});

it.effect.each([
  { visible: true, started: false, closeMain: false },
  { visible: true, started: true, closeMain: false },
])("closes recovery safely with closeMain=$closeMain", ({ visible, started, closeMain }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const checked = yield* Deferred.make<void>();
      const remembered = yield* Deferred.make<void>();
      const shouldRecover = !visible || !started;
      const closed = Promise.withResolvers<void>();
      const loaded: string[] = [];
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const mainListeners = new Map<string, () => void>();
      let closeCount = 0;
      let mainVisible = visible;
      const main = {
        isDestroyed: () => false,
        isVisible: () => mainVisible,
        on: (event: string, listener: () => void) => mainListeners.set(event, listener),
        once: (event: string, listener: () => void) => mainListeners.set(event, listener),
      } as unknown as Electron.BrowserWindow;
      const mainRef = yield* Ref.make(Option.some(main));
      const recovery = {
        isDestroyed: () => false,
        close: () => {
          closeCount++;
          closed.resolve();
        },
        loadURL: (url: string) => {
          loaded.push(url);
          return Promise.resolve();
        },
        once: () => {},
        webContents: { setWindowOpenHandler: () => {}, on: () => {} },
      } as unknown as Electron.BrowserWindow;
      const state = yield* DesktopState.DesktopState;
      if (started) yield* SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Ready" });
      yield* listen.pipe(
        Effect.provide(
          Layer.mergeAll(
            FileSystem.layerNoop({
              readFileString: (path) =>
                path === APP_UPDATE_YML_PATH ? notFound(path) : Effect.succeed("0.1.2"),
              writeFileString: () => Deferred.succeed(remembered, undefined).pipe(Effect.asVoid),
            }),
            layerEnvironment,
            Layer.succeed(ElectronApp.ElectronApp, {
              on: (event: string, listener: (...args: readonly unknown[]) => void) =>
                Effect.sync(() => {
                  appListeners.set(event, listener);
                }),
            } as unknown as ElectronApp.ElectronApp["Service"]),
            Layer.succeed(
              ElectronShell.ElectronShell,
              {} as ElectronShell.ElectronShell["Service"],
            ),
            layerTheme,
            Layer.succeed(ElectronWindow.ElectronWindow, {
              main: Ref.get(mainRef),
              create: () => Effect.succeed(recovery),
            } as unknown as ElectronWindow.ElectronWindow["Service"]),
            Layer.succeed(DesktopUpdates.DesktopUpdates, {
              subscribe: Effect.succeed({
                latest: updateState({ enabled: false, status: "disabled" }),
                changes: Stream.empty,
              }),
              check: () => Deferred.succeed(checked, undefined),
            } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
          ),
        ),
      );
      appListeners.get("browser-window-created")?.({}, main);
      if (started) yield* Deferred.await(remembered);
      yield* SubscriptionRef.set(state.primaryBackendStartup, failing);
      yield* Deferred.await(checked);
      expect(loaded.length).toBe(shouldRecover ? 1 : 0);
      if (shouldRecover) {
        expect(decodeURIComponent(loaded[0]!)).toContain("Failure details");
        if (closeMain) yield* Ref.set(mainRef, Option.none());
        yield* SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Ready" });
        yield* Deferred.await(remembered);
        if (closeMain || !visible) {
          expect(closeCount).toBe(0);
          if (closeMain) {
            yield* Ref.set(mainRef, Option.some(main));
            mainVisible = false;
            appListeners.get("browser-window-created")?.({}, main);
          }
          mainListeners.get("ready-to-show")?.();
          expect(closeCount).toBe(0);
          mainVisible = true;
          const show = mainListeners.get("show");
          expect(show).toBeDefined();
          show!();
        }
        yield* Effect.promise(() => closed.promise);
        expect(closeCount).toBe(1);
      }
    }),
  ).pipe(Effect.provide(DesktopState.layer)),
);

it.effect("downloads the offered update and then installs it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const installed = yield* Deferred.make<boolean>();
      const recovery = makeRecoveryWindow();
      let downloaded = false;
      const offered = updateState({ status: "available", availableVersion: "0.1.4" });
      const state = yield* DesktopState.DesktopState;
      yield* listen.pipe(
        Effect.provide(
          Layer.mergeAll(
            FileSystem.layerNoop({ readFileString: () => Effect.succeed("0.1.3") }),
            layerEnvironment,
            Layer.succeed(ElectronApp.ElectronApp, {
              on: () => Effect.void,
            } as unknown as ElectronApp.ElectronApp["Service"]),
            Layer.succeed(
              ElectronShell.ElectronShell,
              {} as ElectronShell.ElectronShell["Service"],
            ),
            layerTheme,
            Layer.succeed(ElectronWindow.ElectronWindow, {
              main: Effect.succeedNone,
              create: () => Effect.succeed(recovery.window),
            } as unknown as ElectronWindow.ElectronWindow["Service"]),
            Layer.succeed(DesktopUpdates.DesktopUpdates, {
              subscribe: Effect.succeed({ latest: offered, changes: Stream.empty }),
              check: () => Effect.succeed(offered),
              getState: Effect.succeed(offered),
              download: Effect.sync(() => {
                downloaded = true;
                return updateState({ status: "downloaded", downloadedVersion: "0.1.4" });
              }),
              install: Effect.suspend(() => Deferred.succeed(installed, downloaded)).pipe(
                Effect.as(offered),
              ),
            } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
          ),
        ),
      );
      yield* SubscriptionRef.set(state.primaryBackendStartup, failing);
      yield* recovery.shown;
      expect(recovery.loaded[0]).toContain("Update to 0.1.4");
      recovery.click("update");
      expect(yield* Deferred.await(installed)).toBe(true);
    }),
  ).pipe(Effect.provide(DesktopState.layer)),
);

it.effect.each([
  {
    name: "a GitHub feed",
    appUpdateYml: "owner: acme\nrepo: notes-app\nprovider: github\n",
    releasesUrl: "https://github.com/acme/notes-app/releases" as string | null,
  },
  { name: "no update feed", appUpdateYml: null, releasesUrl: null },
])("sends the user to the releases page of $name", ({ appUpdateYml, releasesUrl }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const recovery = makeRecoveryWindow();
      const opened: unknown[] = [];
      const latest = updateState({ status: "up-to-date" });
      const state = yield* DesktopState.DesktopState;
      yield* listen.pipe(
        Effect.provide(
          Layer.mergeAll(
            FileSystem.layerNoop({
              readFileString: (path) =>
                path === APP_UPDATE_YML_PATH && appUpdateYml !== null
                  ? Effect.succeed(appUpdateYml)
                  : notFound(path),
            }),
            layerEnvironment,
            Layer.succeed(ElectronApp.ElectronApp, {
              on: () => Effect.void,
            } as unknown as ElectronApp.ElectronApp["Service"]),
            Layer.succeed(ElectronShell.ElectronShell, {
              openExternal: (url: unknown) =>
                Effect.sync(() => {
                  opened.push(url);
                  return true;
                }),
            } as unknown as ElectronShell.ElectronShell["Service"]),
            layerTheme,
            Layer.succeed(ElectronWindow.ElectronWindow, {
              main: Effect.succeedNone,
              create: () => Effect.succeed(recovery.window),
            } as unknown as ElectronWindow.ElectronWindow["Service"]),
            Layer.succeed(DesktopUpdates.DesktopUpdates, {
              subscribe: Effect.succeed({ latest, changes: Stream.empty }),
              check: () => Effect.succeed(latest),
            } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
          ),
        ),
      );
      yield* SubscriptionRef.set(state.primaryBackendStartup, failing);
      yield* recovery.shown;
      const page = recovery.loaded[0]!;
      expect(page).toContain("Copy details");
      if (releasesUrl === null) {
        expect(page).not.toContain("Open releases");
        return;
      }
      expect(page).toContain("Open releases");
      recovery.click("releases");
      yield* Effect.yieldNow;
      expect(opened).toEqual([releasesUrl]);
    }),
  ).pipe(Effect.provide(DesktopState.layer)),
);
