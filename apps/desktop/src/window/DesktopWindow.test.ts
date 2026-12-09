import { assert, describe, it } from "@effect/vitest";
import { DESKTOP_APP_HOST, DESKTOP_PROD_SCHEME } from "@starter/shared/devProxy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vitest";

const displays = vi.hoisted(() => ({
  bounds: [{ x: 0, y: 0, width: 1920, height: 1080 }],
}));

vi.mock("electron", () => ({
  screen: {
    getAllDisplays: () => displays.bounds.map((bounds) => ({ bounds })),
  },
}));

import type * as Electron from "electron";

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { MENU_ACTION_CHANNEL } from "../ipc/channels.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "./DesktopWindow.ts";

const applicationUrl = `${DESKTOP_PROD_SCHEME}://${DESKTOP_APP_HOST}/`;

type Listener = (...args: ReadonlyArray<never>) => void;

interface FakeWindowState {
  maximized: boolean;
  bounds: Electron.Rectangle;
  normalBounds: Electron.Rectangle;
}

/** Records the listeners and messages DesktopWindow attaches to a BrowserWindow. */
function makeFakeBrowserWindow(initial: Partial<FakeWindowState> = {}) {
  const state: FakeWindowState = {
    maximized: false,
    bounds: { x: 100, y: 100, width: 1100, height: 780 },
    normalBounds: { x: 100, y: 100, width: 1100, height: 780 },
    ...initial,
  };
  const windowListeners = new Map<string, Listener>();
  const webContentsListeners = new Map<string, Listener>();
  const sent: Array<readonly [string, unknown]> = [];
  const loadedUrls: Array<string> = [];
  const spellCheckerLanguages: Array<ReadonlyArray<string>> = [];
  const handlers: {
    windowOpen?: (details: { readonly url: string }) => { readonly action: string };
    permission?: (
      contents: unknown,
      permission: string,
      callback: (permissionGranted: boolean) => void,
    ) => void;
  } = {};
  const emitWindow = (eventName: string) => {
    const listener = windowListeners.get(eventName);
    assert.isDefined(listener, `no ${eventName} listener`);
    Reflect.apply(listener, undefined, []);
  };
  const emitWebContents = (eventName: string, ...args: ReadonlyArray<unknown>) => {
    const listener = webContentsListeners.get(eventName);
    assert.isDefined(listener, `no ${eventName} listener`);
    Reflect.apply(listener, undefined, args);
  };

  const webContents = {
    on: (eventName: string, listener: Listener) =>
      void webContentsListeners.set(eventName, listener),
    once: (eventName: string, listener: Listener) =>
      void webContentsListeners.set(eventName, listener),
    setWindowOpenHandler: (handler: (details: { readonly url: string }) => { action: string }) => {
      handlers.windowOpen = handler;
    },
    session: {
      setPermissionRequestHandler: (handler: NonNullable<typeof handlers.permission>) => {
        handlers.permission = handler;
      },
      availableSpellCheckerLanguages: ["de-DE", "en-GB", "en-US"],
      getSpellCheckerLanguages: () => ["en-US"],
      setSpellCheckerLanguages: (languages: ReadonlyArray<string>) =>
        void spellCheckerLanguages.push(languages),
    },
    getURL: () => applicationUrl,
    isLoadingMainFrame: () => false,
    send: (channel: string, payload: unknown) => void sent.push([channel, payload]),
    setBackgroundThrottling: () => undefined,
    openDevTools: () => undefined,
  };
  const fake = {
    webContents,
    isDestroyed: () => false,
    isMinimized: () => false,
    isFullScreen: () => false,
    isMaximized: () => state.maximized,
    getBounds: () => state.bounds,
    getNormalBounds: () => state.normalBounds,
    on: (eventName: string, listener: Listener) => void windowListeners.set(eventName, listener),
    once: (eventName: string, listener: Listener) => void windowListeners.set(eventName, listener),
    loadURL: (url: string) => {
      loadedUrls.push(url);
      return Promise.resolve();
    },
    maximize: () => {
      state.maximized = true;
      state.bounds = displays.bounds[0] ?? state.bounds;
      emitWindow("maximize");
      emitWindow("resize");
    },
    setTitle: () => undefined,
    setBackgroundColor: () => undefined,
  };
  // The fake implements only the BrowserWindow members DesktopWindow touches.
  const window = fake as unknown as Electron.BrowserWindow;
  const navigate = (url: string) => {
    const listener = webContentsListeners.get("will-navigate");
    assert.isDefined(listener, "no will-navigate listener");
    let prevented = false;
    const event = { preventDefault: () => void (prevented = true) };
    Reflect.apply(listener, undefined, [event, url]);
    return prevented;
  };
  return {
    window,
    state,
    sent,
    loadedUrls,
    spellCheckerLanguages,
    handlers,
    emitWindow,
    emitWebContents,
    navigate,
  };
}

const layerTest = (input: {
  readonly window: Electron.BrowserWindow;
  readonly createdCount?: Ref.Ref<number>;
  readonly openedExternal?: Array<unknown>;
  readonly settings?: DesktopAppSettings.DesktopSettings;
  readonly onReveal?: (window: Electron.BrowserWindow) => void;
  readonly platform?: NodeJS.Platform;
  readonly preferredSystemLanguages?: ReadonlyArray<string>;
}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const mainWindow = yield* Ref.make(Option.none<Electron.BrowserWindow>());
      const electronWindow = Layer.mock(ElectronWindow.ElectronWindow, {
        create: () =>
          (input.createdCount ? Ref.update(input.createdCount, (n) => n + 1) : Effect.void).pipe(
            Effect.as(input.window),
          ),
        main: Ref.get(mainWindow),
        currentMainOrFirst: Ref.get(mainWindow),
        setMain: (window) => Ref.set(mainWindow, Option.some(window)),
        clearMain: () => Ref.set(mainWindow, Option.none()),
        reveal: (window) => Effect.sync(() => input.onReveal?.(window)),
        destroyAll: Effect.void,
      });
      return DesktopWindow.layer.pipe(
        Layer.provideMerge(electronWindow),
        Layer.provideMerge(
          Layer.mock(ElectronShell.ElectronShell, {
            openExternal: (url) =>
              Effect.sync(() => {
                input.openedExternal?.push(url);
                return true;
              }),
          }),
        ),
        Layer.provideMerge(
          Layer.mock(ElectronTheme.ElectronTheme, { shouldUseDarkColors: Effect.succeed(false) }),
        ),
        Layer.provideMerge(Layer.mock(ElectronMenu.ElectronMenu, {})),
        Layer.provideMerge(
          Layer.mock(ElectronApp.ElectronApp, {
            preferredSystemLanguages: Effect.succeed(input.preferredSystemLanguages ?? ["en-US"]),
          }),
        ),
        Layer.provideMerge(
          Layer.succeed(DesktopAssets.DesktopAssets, {
            iconPaths: { ico: Option.none(), png: Option.none() },
          }),
        ),
        Layer.provideMerge(DesktopAppSettings.layerTest(input.settings)),
        Layer.provideMerge(DesktopState.layer),
        Layer.provideMerge(
          DesktopEnvironment.layer({
            dirname: "/app/apps/desktop/dist-electron",
            homeDirectory: "/home/user",
            platform: input.platform ?? "darwin",
            appVersion: "1.0.0",
            appPath: "/app",
            isPackaged: true,
            resourcesPath: "/app/resources",
            electronVersion: "45.0.0",
          }).pipe(Layer.provide(Layer.mergeAll(Path.layer, DesktopConfig.layerTest({})))),
        ),
      );
    }),
  );

describe("DesktopWindow", () => {
  it("restores saved bounds only when they fit within a connected display", () => {
    const saved = { x: 2040, y: 80, width: 1320, height: 880 };
    const primary = { x: 0, y: 0, width: 1920, height: 1080 };
    const secondary = { x: 1920, y: 0, width: 2560, height: 1440 };

    assert.deepStrictEqual(
      DesktopWindow.resolveInitialMainWindowBounds(saved, [primary, secondary]),
      saved,
    );
    assert.deepStrictEqual(
      DesktopWindow.resolveInitialMainWindowBounds(saved, [primary]),
      DesktopAppSettings.DEFAULT_MAIN_WINDOW_SIZE,
    );
  });

  it("treats only the app's own scheme and host as same-origin navigation", () => {
    assert.isTrue(
      DesktopWindow.isSameOriginRendererNavigation({
        applicationUrl,
        navigationUrl: `${applicationUrl}notes?id=1#latest`,
      }),
    );
    for (const navigationUrl of [
      `${DESKTOP_PROD_SCHEME}://other/`,
      `${DESKTOP_PROD_SCHEME}://${DESKTOP_APP_HOST}:8080/`,
      `${DESKTOP_PROD_SCHEME}://user@other/`,
      "file:///etc/passwd",
      "data:text/html,<p>hi</p>",
      "javascript:alert(1)",
      "about:blank",
      "https://example.com/",
    ]) {
      assert.isFalse(
        DesktopWindow.isSameOriginRendererNavigation({ applicationUrl, navigationUrl }),
        navigationUrl,
      );
    }
  });

  it.effect("waits for backend startup before activate opens a new window", () =>
    Effect.gen(function* () {
      const fake = makeFakeBrowserWindow();
      const createdCount = yield* Ref.make(0);
      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        const state = yield* DesktopState.DesktopState;

        yield* desktopWindow.activate;
        assert.strictEqual(yield* Ref.get(createdCount), 0);

        yield* Ref.set(state.backendStarted, true);
        yield* desktopWindow.activate;
        assert.strictEqual(yield* Ref.get(createdCount), 1);
      }).pipe(Effect.provide(layerTest({ window: fake.window, createdCount })));
    }),
  );

  it.effect("opens no window once quitting has started", () =>
    Effect.gen(function* () {
      const fake = makeFakeBrowserWindow();
      const createdCount = yield* Ref.make(0);
      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        const state = yield* DesktopState.DesktopState;
        yield* Ref.set(state.quitting, true);

        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
        yield* desktopWindow.activate;
        yield* desktopWindow.dispatchMenuAction("open-settings");
        const ensured = yield* desktopWindow.ensureMain;

        assert.isTrue(Option.isNone(ensured));
        assert.strictEqual(yield* Ref.get(createdCount), 0);
        assert.deepStrictEqual(fake.sent, []);
      }).pipe(Effect.provide(layerTest({ window: fake.window, createdCount })));
    }),
  );

  it.effect("delivers a menu action to the main window, opening it if needed", () =>
    Effect.gen(function* () {
      const fake = makeFakeBrowserWindow();
      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.dispatchMenuAction("new-note");
        assert.deepStrictEqual(fake.sent, [[MENU_ACTION_CHANNEL, "new-note"]]);
      }).pipe(Effect.provide(layerTest({ window: fake.window })));
    }),
  );

  it.effect("saves a maximized window's normal bounds and state when it closes", () =>
    Effect.gen(function* () {
      const fake = makeFakeBrowserWindow({
        maximized: true,
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        normalBounds: { x: 220, y: 140, width: 1380, height: 920 },
      });
      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        fake.emitWindow("close");
        yield* Effect.yieldNow;

        const saved = yield* settings.get;
        assert.deepStrictEqual(saved.mainWindowBounds, {
          x: 220,
          y: 140,
          width: 1380,
          height: 920,
        });
        assert.isTrue(saved.mainWindowMaximized);
      }).pipe(Effect.provide(layerTest({ window: fake.window })));
    }),
  );

  it.effect("keeps navigation on the app origin and sends web links to the system browser", () =>
    Effect.gen(function* () {
      const fake = makeFakeBrowserWindow();
      const openedExternal: Array<unknown> = [];
      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        assert.isFalse(fake.navigate(`${applicationUrl}notes`));
        assert.isTrue(fake.navigate(`${DESKTOP_PROD_SCHEME}://other/`));
        assert.isTrue(fake.navigate("file:///etc/passwd"));
        assert.isTrue(fake.navigate("https://example.com/docs"));

        const windowOpen = fake.handlers.windowOpen;
        assert.isDefined(windowOpen);
        assert.deepStrictEqual(windowOpen({ url: "https://example.com/popup" }), {
          action: "deny",
        });
        assert.deepStrictEqual(windowOpen({ url: "file:///etc/passwd" }), { action: "deny" });
        yield* Effect.yieldNow;

        assert.deepStrictEqual(openedExternal, [
          "https://example.com/docs",
          "https://example.com/popup",
        ]);
      }).pipe(Effect.provide(layerTest({ window: fake.window, openedExternal })));
    }),
  );

  it.effect.each(["renderer", "backend"] as const)(
    "reveals the painted boot shell when %s becomes ready first",
    (first) =>
      Effect.gen(function* () {
        const fake = makeFakeBrowserWindow();
        const createdCount = yield* Ref.make(0);
        const reveal = vi.fn();
        const painted = Promise.withResolvers<void>();
        yield* Effect.gen(function* () {
          const windows = yield* DesktopWindow.DesktopWindow;
          yield* windows.ensureMain;
          assert.equal(fake.loadedUrls.length, 1);
          yield* windows.activate;
          yield* windows.dispatchMenuAction("open-settings");
          assert.equal(reveal.mock.calls.length, 0);
          if (first === "backend") {
            yield* windows.handleBackendReady(new URL("http://127.0.0.1:3773"));
            assert.equal(reveal.mock.calls.length, 0);
          }
          fake.emitWindow("ready-to-show");
          yield* Effect.promise(() => painted.promise);
          assert.equal(reveal.mock.calls.length, 1);
          yield* windows.handleBackendReady(new URL("http://127.0.0.1:3773"));
          assert.equal(yield* Ref.get(createdCount), 1);
          assert.equal(reveal.mock.calls.length, 1);
          yield* windows.activate;
          assert.equal(reveal.mock.calls.length, 2);
        }).pipe(
          Effect.provide(
            layerTest({
              window: fake.window,
              createdCount,
              onReveal: () => {
                reveal();
                painted.resolve();
              },
            }),
          ),
        );
      }),
  );

  it.effect("preserves unrestorable bounds until the user changes the window", () =>
    Effect.gen(function* () {
      const fake = makeFakeBrowserWindow();
      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        fake.emitWindow("close");
        yield* Effect.promise(() => Promise.resolve());
        assert.deepStrictEqual((yield* settings.get).mainWindowBounds, {
          x: 2040,
          y: 80,
          width: 1320,
          height: 880,
        });

        fake.state.bounds = { x: 80, y: 60, width: 1280, height: 840 };
        fake.emitWindow("move");
        yield* TestClock.adjust(500);
        yield* Effect.promise(() => Promise.resolve());
        assert.deepStrictEqual((yield* settings.get).mainWindowBounds, {
          x: 80,
          y: 60,
          width: 1280,
          height: 840,
        });
      }).pipe(
        Effect.provide(
          layerTest({
            window: fake.window,
            settings: {
              mainWindowBounds: { x: 2040, y: 80, width: 1320, height: 880 },
              mainWindowMaximized: false,
              themePreference: "system",
            },
          }),
        ),
      );
    }),
  );

  it.effect("keeps unrestorable bounds when the app maximizes the window at startup", () =>
    Effect.gen(function* () {
      const fake = makeFakeBrowserWindow();
      const savedBounds = { x: 2040, y: 80, width: 1320, height: 880 };
      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        fake.emitWindow("ready-to-show");
        yield* Effect.yieldNow;
        assert.isTrue(fake.state.maximized);
        yield* TestClock.adjust(500);
        fake.emitWindow("close");
        yield* Effect.promise(() => Promise.resolve());

        const saved = yield* settings.get;
        assert.deepStrictEqual(saved.mainWindowBounds, savedBounds);
        assert.isTrue(saved.mainWindowMaximized);
      }).pipe(
        Effect.provide(
          layerTest({
            window: fake.window,
            settings: {
              mainWindowBounds: savedBounds,
              mainWindowMaximized: true,
              themePreference: "system",
            },
          }),
        ),
      );
    }),
  );

  it.effect(
    "persists bounds on the display a maximized window was moved to (1920 x 1080, normal on display 1)",
    () =>
      Effect.gen(function* () {
        const displayOne = { x: 0, y: 0, width: 1920, height: 1080 };
        const displayTwo = { x: 1920, y: 0, width: 1920, height: 1080 };
        const connectedDisplays = displays.bounds;
        displays.bounds = [displayOne, displayTwo];
        const fake = makeFakeBrowserWindow({
          maximized: true,
          bounds: displayTwo,
          normalBounds: { x: 220, y: 140, width: 1380, height: 920 },
        });
        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          const settings = yield* DesktopAppSettings.DesktopAppSettings;
          yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

          fake.emitWindow("move");
          yield* TestClock.adjust(500);
          yield* Effect.promise(() => Promise.resolve());

          const saved = yield* settings.get;
          const persisted = saved.mainWindowBounds;
          assert.isNotNull(persisted, "maximized window bounds were not persisted");
          const persistedDisplay = [displayOne, displayTwo].findIndex(
            (display) =>
              persisted.x >= display.x &&
              persisted.y >= display.y &&
              persisted.x + persisted.width <= display.x + display.width &&
              persisted.y + persisted.height <= display.y + display.height,
          );
          assert.equal(
            persistedDisplay,
            1,
            `window maximized on display 2 persisted bounds ${JSON.stringify(persisted)}, which restore on display ${persistedDisplay + 1}`,
          );
          assert.isTrue(saved.mainWindowMaximized);
        }).pipe(
          Effect.provide(layerTest({ window: fake.window })),
          Effect.ensuring(Effect.sync(() => (displays.bounds = connectedDisplays))),
        );
      }),
  );

  it.effect(
    "brings the window back after the renderer dies more often than the reload budget",
    () =>
      Effect.gen(function* () {
        const fake = makeFakeBrowserWindow();
        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

          for (let crash = 1; crash <= 4; crash++) {
            const loadsBefore = fake.loadedUrls.length;
            fake.emitWebContents(
              "render-process-gone",
              {},
              { reason: "oom", exitCode: -536870904 },
            );
            yield* TestClock.adjust(crash < 4 ? 1_000 : 60_000);
            yield* Effect.promise(() => Promise.resolve());
            assert.isAbove(
              fake.loadedUrls.length,
              loadsBefore,
              `window shows nothing after renderer crash ${crash}`,
            );
          }
        }).pipe(Effect.provide(layerTest({ window: fake.window })));
      }),
  );

  it.effect("grants only the renderer's allowed permissions", () =>
    Effect.gen(function* () {
      const fake = makeFakeBrowserWindow();
      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const answerPermission = fake.handlers.permission;
        assert.isDefined(answerPermission);
        const answers = ["clipboard-sanitized-write", "notifications", "openExternal"].map(
          (permission) => {
            let granted: boolean | undefined;
            answerPermission(fake.window.webContents, permission, (answer) => {
              granted = answer;
            });
            return granted;
          },
        );
        assert.deepStrictEqual(answers, [true, false, false]);
      }).pipe(Effect.provide(layerTest({ window: fake.window })));
    }),
  );

  it.effect("checks spelling in the system languages instead of the packaged en-US", () =>
    Effect.gen(function* () {
      const fake = makeFakeBrowserWindow();
      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
        assert.deepStrictEqual(fake.spellCheckerLanguages, [["en-GB", "de-DE"]]);
      }).pipe(
        Effect.provide(
          layerTest({
            window: fake.window,
            platform: "linux",
            preferredSystemLanguages: ["en-GB", "de-DE"],
          }),
        ),
      );
    }),
  );
});
