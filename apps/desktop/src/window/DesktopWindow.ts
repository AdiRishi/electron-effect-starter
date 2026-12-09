import type { DesktopMenuAction } from "@starter/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";

import * as Electron from "electron";

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import { getDesktopUrl } from "../electron/ElectronProtocol.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { MENU_ACTION_CHANNEL } from "../ipc/channels.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import { resolveSpellCheckerLanguages } from "./SpellCheckerLanguages.ts";

const MAIN_WINDOW_BOUNDS_PERSIST_DEBOUNCE = Duration.millis(500);
const DEVELOPMENT_LOAD_RETRY_DELAYS_MS = [100, 250, 500, 1_000, 2_000] as const;
const RENDERER_RECOVERY_RELOAD_DELAY_MS = 500;
const RENDERER_RECOVERY_MAX_ATTEMPTS = 3;
const RENDERER_RECOVERY_WINDOW_MS = 60_000;
// Chromium net errors a dev server produces while it starts: refused, reset, aborted, timed out.
const DEVELOPMENT_RETRYABLE_LOAD_ERROR_CODES = new Set([-2, -7, -9, -102, -105, -106, -118]);
// A product adds the permissions its renderer uses. Everything else is denied, including
// openExternal, which Chromium would otherwise grant to hand a navigation to an OS protocol handler.
const RENDERER_PERMISSIONS: ReadonlySet<string> = new Set(["clipboard-sanitized-write"]);

type DesktopWindowRuntimeServices =
  | DesktopEnvironment.DesktopEnvironment
  | DesktopState.DesktopState
  | DesktopAppSettings.DesktopAppSettings
  | ElectronMenu.ElectronMenu
  | ElectronShell.ElectronShell
  | ElectronWindow.ElectronWindow;

export type DesktopWindowError = ElectronWindow.ElectronWindowOperationError;

export class DesktopWindow extends Context.Service<
  DesktopWindow,
  {
    readonly ensureMain: Effect.Effect<Option.Option<Electron.BrowserWindow>, DesktopWindowError>;
    readonly activate: Effect.Effect<void, DesktopWindowError>;
    readonly handleBackendReady: (httpBaseUrl: URL) => Effect.Effect<void, DesktopWindowError>;
    readonly flushMainWindowBounds: Effect.Effect<void>;
    readonly dispatchMenuAction: (
      action: DesktopMenuAction,
    ) => Effect.Effect<void, DesktopWindowError>;
    readonly syncAppearance: Effect.Effect<void>;
  }
>()("@starter/desktop/window/DesktopWindow") {}

const { logInfo: logWindowInfo, logWarning: logWindowWarning } =
  makeComponentLogger("desktop-window");

export type DisplayBounds = Pick<Electron.Rectangle, "x" | "y" | "width" | "height">;

// A window snapped to a display edge can be reported 1px past that edge.
const SAVED_BOUNDS_EDGE_TOLERANCE_PX = 1;

function windowFitsWithinDisplay(windowBounds: DisplayBounds, displayBounds: DisplayBounds) {
  const tolerance = SAVED_BOUNDS_EDGE_TOLERANCE_PX;
  return (
    windowBounds.x >= displayBounds.x - tolerance &&
    windowBounds.y >= displayBounds.y - tolerance &&
    windowBounds.x + windowBounds.width <= displayBounds.x + displayBounds.width + tolerance &&
    windowBounds.y + windowBounds.height <= displayBounds.y + displayBounds.height + tolerance
  );
}

function overlapArea(left: DisplayBounds, right: DisplayBounds): number {
  const width = Math.min(left.x + left.width, right.x + right.width) - Math.max(left.x, right.x);
  const height = Math.min(left.y + left.height, right.y + right.height) - Math.max(left.y, right.y);
  return width > 0 && height > 0 ? width * height : 0;
}

function displayMatching(
  bounds: DisplayBounds,
  displays: ReadonlyArray<DisplayBounds>,
): DisplayBounds | undefined {
  let match: DisplayBounds | undefined;
  let matchArea = 0;
  for (const display of displays) {
    const area = overlapArea(bounds, display);
    if (area > matchArea) {
      match = display;
      matchArea = area;
    }
  }
  return match;
}

/** Normal bounds of a maximized window can sit on, or straddle into, another display than the window. */
function normalBoundsOnWindowDisplay(
  normalBounds: DisplayBounds,
  windowBounds: DisplayBounds,
  displays: ReadonlyArray<DisplayBounds>,
): DisplayBounds {
  const target = displayMatching(windowBounds, displays);
  if (target === undefined || windowFitsWithinDisplay(normalBounds, target)) {
    return normalBounds;
  }
  const source = displayMatching(normalBounds, displays) ?? target;
  const width = Math.min(normalBounds.width, target.width);
  const height = Math.min(normalBounds.height, target.height);
  const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);
  return {
    x: clamp(target.x + normalBounds.x - source.x, target.x, target.x + target.width - width),
    y: clamp(target.y + normalBounds.y - source.y, target.y, target.y + target.height - height),
    width,
    height,
  };
}

/** Saved bounds are restored only when they still fit on a connected display. */
export function resolveInitialMainWindowBounds(
  persistedBounds: DesktopAppSettings.DesktopWindowBounds | null,
  displays: ReadonlyArray<DisplayBounds>,
): DesktopAppSettings.DesktopWindowBounds | typeof DesktopAppSettings.DEFAULT_MAIN_WINDOW_SIZE {
  if (
    persistedBounds !== null &&
    displays.some((display) => windowFitsWithinDisplay(persistedBounds, display))
  ) {
    return persistedBounds;
  }
  return DesktopAppSettings.DEFAULT_MAIN_WINDOW_SIZE;
}

export function isSameOriginRendererNavigation(input: {
  readonly applicationUrl: string;
  readonly navigationUrl: string;
}): boolean {
  try {
    const applicationUrl = new URL(input.applicationUrl);
    const navigationUrl = new URL(input.navigationUrl);
    // Node serializes custom-scheme origins as "null", even for different hosts and schemes.
    return (
      applicationUrl.host !== "" &&
      navigationUrl.protocol === applicationUrl.protocol &&
      navigationUrl.host === applicationUrl.host
    );
  } catch {
    return false;
  }
}

function readDisplayBoundsOrEmpty(): ReadonlyArray<DisplayBounds> {
  try {
    return Electron.screen.getAllDisplays().map((display) => display.bounds);
  } catch {
    return [];
  }
}

function windowBoundsEqual(
  left: DesktopAppSettings.DesktopWindowBounds,
  right: DesktopAppSettings.DesktopWindowBounds,
): boolean {
  return (
    left.x === right.x &&
    left.y === right.y &&
    left.width === right.width &&
    left.height === right.height
  );
}

function getIconOption(
  iconPaths: DesktopAssets.DesktopIconPaths,
  platform: NodeJS.Platform,
): { icon: string } | Record<string, never> {
  if (platform === "darwin") return {};
  return Option.match(iconPaths[platform === "win32" ? "ico" : "png"], {
    onNone: () => ({}),
    onSome: (icon) => ({ icon }),
  });
}

const windowBackgroundColor = (shouldUseDarkColors: boolean) =>
  shouldUseDarkColors ? "#0a0a0a" : "#ffffff";

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const desktopState = yield* DesktopState.DesktopState;
  const assets = yield* DesktopAssets.DesktopAssets;
  const electronMenu = yield* ElectronMenu.ElectronMenu;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronShell = yield* ElectronShell.ElectronShell;
  const electronTheme = yield* ElectronTheme.ElectronTheme;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const context = yield* Effect.context<DesktopWindowRuntimeServices>();
  const runFork = Effect.runForkWith(context);
  const runPromise = Effect.runPromiseWith(context);
  const mainWindowMutex = yield* Semaphore.make(1);
  const pendingMainReveals = new WeakMap<Electron.BrowserWindow, Effect.Effect<void>>();
  const revealMain = Effect.fn("DesktopWindow.revealMain")((window: Electron.BrowserWindow) =>
    Effect.suspend(() => pendingMainReveals.get(window) ?? electronWindow.reveal(window)),
  );
  const applicationUrl = getDesktopUrl(environment.isDevelopment);
  let flushMainWindowBounds: Effect.Effect<void> = Effect.void;

  const installContextMenu = (window: Electron.BrowserWindow) => {
    window.webContents.on("context-menu", (event, params) => {
      event.preventDefault();
      if (window.isDestroyed()) return;
      const template: Electron.MenuItemConstructorOptions[] = [];
      if (params.misspelledWord) {
        for (const suggestion of params.dictionarySuggestions.slice(0, 5)) {
          template.push({
            label: suggestion,
            click: () => {
              if (!window.isDestroyed()) window.webContents.replaceMisspelling(suggestion);
            },
          });
        }
        if (params.dictionarySuggestions.length === 0) {
          template.push({ label: "No suggestions", enabled: false });
        }
        template.push({ type: "separator" });
      }
      template.push(
        { role: "cut", enabled: params.editFlags.canCut },
        { role: "copy", enabled: params.editFlags.canCopy },
        { role: "paste", enabled: params.editFlags.canPaste },
        { role: "selectAll", enabled: params.editFlags.canSelectAll },
      );
      void runPromise(
        electronMenu.popupTemplate({
          window,
          template,
          ...(params.frame ? { frame: params.frame } : {}),
        }),
      );
    });
  };

  const createWindow = Effect.fn("DesktopWindow.createWindow")(function* (): Effect.fn.Return<
    Option.Option<Electron.BrowserWindow>,
    DesktopWindowError
  > {
    if (yield* Ref.get(desktopState.quitting)) return Option.none();
    const shouldUseDarkColors = yield* electronTheme.shouldUseDarkColors;
    const persistedSettings = yield* desktopSettings.get;
    const persistedBounds = persistedSettings.mainWindowBounds;
    const initialBounds = resolveInitialMainWindowBounds(
      persistedBounds,
      readDisplayBoundsOrEmpty(),
    );
    const restoredPersistedBounds = persistedBounds !== null && initialBounds === persistedBounds;
    if (persistedBounds !== null && !restoredPersistedBounds) {
      yield* logWindowWarning("saved main window bounds do not fit a display; using defaults");
    }
    const window = yield* electronWindow.create({
      ...initialBounds,
      minWidth: DesktopAppSettings.MIN_MAIN_WINDOW_SIZE.width,
      minHeight: DesktopAppSettings.MIN_MAIN_WINDOW_SIZE.height,
      show: false,
      autoHideMenuBar: true,
      backgroundColor: windowBackgroundColor(shouldUseDarkColors),
      ...getIconOption(assets.iconPaths, environment.platform),
      title: environment.displayName,
      webPreferences: {
        preload: environment.preloadPath,
        // Hidden-renderer throttling stalls first paint; re-enabled after the first reveal.
        backgroundThrottling: false,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    if (yield* Ref.get(desktopState.quitting)) {
      yield* electronWindow.destroyAll.pipe(Effect.ignoreCause);
      return Option.none();
    }

    pendingMainReveals.set(window, Effect.void);
    let boundsPersistFiber: Fiber.Fiber<void> | undefined;
    // Defaults replaced unrestorable bounds; keep the saved ones until the user moves the window.
    let boundsPersistenceEnabled = persistedBounds === null || restoredPersistedBounds;
    let lastPersistableState: {
      readonly bounds: DesktopAppSettings.DesktopWindowBounds;
      readonly isMaximized: boolean;
    } | null = null;
    const readPersistableState = () => {
      if (window.isDestroyed()) return null;
      // Minimized windows report stale bounds on some platforms; keep the last state seen.
      if (window.isMinimized()) return lastPersistableState;
      const isMaximized = window.isMaximized();
      const bounds =
        window.isFullScreen() || isMaximized
          ? normalBoundsOnWindowDisplay(
              window.getNormalBounds(),
              window.getBounds(),
              readDisplayBoundsOrEmpty(),
            )
          : window.getBounds();
      const persistableBounds = DesktopAppSettings.normalizeMainWindowBounds({
        x: Math.round(bounds.x),
        y: Math.round(bounds.y),
        width: Math.round(bounds.width),
        height: Math.round(bounds.height),
      });
      lastPersistableState =
        persistableBounds === null ? null : { bounds: persistableBounds, isMaximized };
      return lastPersistableState;
    };
    const fallbackWindowBounds = boundsPersistenceEnabled
      ? null
      : (readPersistableState()?.bounds ?? null);
    const fallbackWindowMaximized = persistedSettings.mainWindowMaximized;
    const persistCurrentBounds = Effect.suspend(() => {
      const state = boundsPersistenceEnabled ? readPersistableState() : null;
      return state === null
        ? Effect.void
        : desktopSettings.setMainWindowBounds(state.bounds, state.isMaximized).pipe(
            Effect.asVoid,
            Effect.catch((error) =>
              logWindowWarning("failed to persist main window bounds", { message: error.message }),
            ),
          );
    });
    const cancelScheduledPersist = () => {
      if (boundsPersistFiber === undefined) return;
      const fiber = boundsPersistFiber;
      boundsPersistFiber = undefined;
      runFork(Fiber.interrupt(fiber));
    };
    const scheduleBoundsPersist = () => {
      const state = readPersistableState();
      if (
        !boundsPersistenceEnabled &&
        (state === null ||
          (fallbackWindowBounds !== null &&
            windowBoundsEqual(state.bounds, fallbackWindowBounds) &&
            state.isMaximized === fallbackWindowMaximized))
      ) {
        return;
      }
      boundsPersistenceEnabled = true;
      cancelScheduledPersist();
      boundsPersistFiber = runFork(
        Effect.sleep(MAIN_WINDOW_BOUNDS_PERSIST_DEBOUNCE).pipe(
          Effect.andThen(persistCurrentBounds),
        ),
      );
    };
    flushMainWindowBounds = Effect.sync(cancelScheduledPersist).pipe(
      Effect.andThen(persistCurrentBounds),
    );

    installContextMenu(window);
    // Popups never open inside the app; http, https and mailto links go to the system handler.
    window.webContents.setWindowOpenHandler(({ url }) => {
      if (Option.isSome(ElectronShell.parseSafeExternalUrl(url))) {
        void runPromise(electronShell.openExternal(url));
      }
      return { action: "deny" };
    });
    window.webContents.session.setPermissionRequestHandler((_contents, permission, callback) =>
      callback(RENDERER_PERMISSIONS.has(permission)),
    );
    // macOS's native checker follows the system languages; elsewhere Chromium keeps en-US.
    if (environment.platform !== "darwin") {
      const session = window.webContents.session;
      const spellCheckerLanguages = resolveSpellCheckerLanguages(
        session.getSpellCheckerLanguages(),
        yield* electronApp.preferredSystemLanguages,
        session.availableSpellCheckerLanguages,
      );
      if (spellCheckerLanguages) session.setSpellCheckerLanguages(spellCheckerLanguages);
    }
    window.webContents.on("will-navigate", (event, url) => {
      if (isSameOriginRendererNavigation({ applicationUrl, navigationUrl: url })) return;
      event.preventDefault();
      if (Option.isSome(ElectronShell.parseSafeExternalUrl(url))) {
        void runPromise(electronShell.openExternal(url));
      }
    });

    window.on("page-title-updated", (event, title) => {
      if (title.trim() !== "") return;
      event.preventDefault();
      window.setTitle(environment.displayName);
    });
    window.on("resize", scheduleBoundsPersist);
    window.on("move", scheduleBoundsPersist);
    window.on("maximize", scheduleBoundsPersist);
    window.on("unmaximize", scheduleBoundsPersist);
    window.on("close", () => {
      runFork(flushMainWindowBounds);
    });

    let developmentLoadRetryIndex = 0;
    let developmentLoadRetryFiber: Fiber.Fiber<void> | undefined;
    let rendererRecoveryTimestamps: number[] = [];
    const clearDevelopmentLoadRetry = () => {
      if (developmentLoadRetryFiber === undefined) return;
      const retryFiber = developmentLoadRetryFiber;
      developmentLoadRetryFiber = undefined;
      runFork(Fiber.interrupt(retryFiber));
    };
    const loadApplication = () => {
      if (window.isDestroyed()) return;
      void window.loadURL(applicationUrl).catch(() => undefined);
    };
    const scheduleDevelopmentLoadRetry = () => {
      if (developmentLoadRetryFiber !== undefined || window.isDestroyed()) return undefined;
      const retryInMs =
        DEVELOPMENT_LOAD_RETRY_DELAYS_MS[
          Math.min(developmentLoadRetryIndex, DEVELOPMENT_LOAD_RETRY_DELAYS_MS.length - 1)
        ] ?? 2_000;
      developmentLoadRetryIndex += 1;
      developmentLoadRetryFiber = runFork(
        Effect.sleep(Duration.millis(retryInMs)).pipe(
          Effect.andThen(
            Effect.sync(() => {
              developmentLoadRetryFiber = undefined;
              loadApplication();
            }),
          ),
        ),
      );
      return retryInMs;
    };

    window.webContents.on("did-finish-load", () => {
      if (
        environment.isDevelopment &&
        !isSameOriginRendererNavigation({
          applicationUrl,
          navigationUrl: window.webContents.getURL(),
        })
      ) {
        return;
      }
      clearDevelopmentLoadRetry();
      developmentLoadRetryIndex = 0;
    });
    window.webContents.on(
      "did-fail-load",
      (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame) return;
        const retryInMs =
          environment.isDevelopment &&
          DEVELOPMENT_RETRYABLE_LOAD_ERROR_CODES.has(errorCode) &&
          isSameOriginRendererNavigation({ applicationUrl, navigationUrl: validatedURL })
            ? scheduleDevelopmentLoadRetry()
            : undefined;
        runFork(
          logWindowWarning("main window failed to load", {
            errorCode,
            errorDescription,
            url: validatedURL,
            ...(retryInMs === undefined ? {} : { retryInMs }),
          }),
        );
      },
    );
    window.webContents.on("render-process-gone", (_event, details) => {
      const recoverable =
        details.reason === "crashed" ||
        details.reason === "oom" ||
        details.reason === "killed" ||
        details.reason === "abnormal-exit";
      runFork(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          rendererRecoveryTimestamps = rendererRecoveryTimestamps.filter(
            (timestamp) => now - timestamp < RENDERER_RECOVERY_WINDOW_MS,
          );
          const shouldRecover = recoverable && !window.isDestroyed();
          // Past the budget, wait for the oldest attempt to leave the window instead of
          // giving up, so a crash loop backs off but never leaves the window blank.
          const oldestAttempt =
            rendererRecoveryTimestamps.length >= RENDERER_RECOVERY_MAX_ATTEMPTS
              ? rendererRecoveryTimestamps[
                  rendererRecoveryTimestamps.length - RENDERER_RECOVERY_MAX_ATTEMPTS
                ]
              : undefined;
          const reloadInMs =
            oldestAttempt === undefined
              ? RENDERER_RECOVERY_RELOAD_DELAY_MS
              : Math.max(
                  RENDERER_RECOVERY_RELOAD_DELAY_MS,
                  oldestAttempt + RENDERER_RECOVERY_WINDOW_MS - now,
                );
          yield* logWindowWarning("main window render process gone", {
            reason: details.reason,
            exitCode: details.exitCode,
            recovering: shouldRecover,
            ...(shouldRecover ? { reloadInMs } : {}),
          });
          if (!shouldRecover) return;
          rendererRecoveryTimestamps.push(now + reloadInMs);
          yield* Effect.sleep(Duration.millis(reloadInMs));
          loadApplication();
        }),
      );
    });

    let rendererReady = false;
    let firstRevealComplete = false;
    const revealWhenReady = Effect.gen(function* () {
      if (
        !rendererReady ||
        firstRevealComplete ||
        window.isDestroyed() ||
        (yield* Ref.get(desktopState.quitting))
      )
        return;
      firstRevealComplete = true;
      pendingMainReveals.delete(window);
      window.webContents.setBackgroundThrottling(true);
      if (persistedSettings.mainWindowMaximized) window.maximize();
      yield* electronWindow.reveal(window);
    });
    pendingMainReveals.set(window, revealWhenReady);
    // Linux compositors may never emit ready-to-show for a hidden window, so the first load reveals it too.
    const revealOnce = () => {
      if (rendererReady) return;
      rendererReady = true;
      void runPromise(revealWhenReady);
    };
    window.once("ready-to-show", revealOnce);
    if (environment.platform === "linux") {
      window.webContents.once("did-finish-load", revealOnce);
    }

    // Desktop IPC only answers the main window, so register it before its renderer can call in.
    yield* electronWindow.setMain(window);
    loadApplication();
    if (environment.isDevelopment) {
      window.webContents.openDevTools({ mode: "detach" });
    }

    window.on("closed", () => {
      clearDevelopmentLoadRetry();
      cancelScheduledPersist();
      flushMainWindowBounds = Effect.void;
      runFork(electronWindow.clearMain(Option.some(window)));
    });

    yield* logWindowInfo("main window created");
    return Option.some(window);
  });

  const ensureMain = Effect.gen(function* () {
    if (yield* Ref.get(desktopState.quitting)) return Option.none<Electron.BrowserWindow>();
    const existingWindow = yield* electronWindow.main;
    if (Option.isSome(existingWindow)) return existingWindow;
    return yield* createWindow();
  }).pipe(mainWindowMutex.withPermits(1), Effect.withSpan("DesktopWindow.ensureMain"));

  return DesktopWindow.of({
    ensureMain,
    // Wait until bootstrap has registered the protocol, IPC handlers, and requested backend start.
    // After that, the renderer waits for readiness itself.
    activate: Effect.gen(function* () {
      if (yield* Ref.get(desktopState.quitting)) return;
      const existingWindow = yield* electronWindow.currentMainOrFirst;
      if (Option.isSome(existingWindow)) {
        yield* revealMain(existingWindow.value);
        return;
      }
      if (!(yield* Ref.get(desktopState.backendStarted))) return;
      yield* ensureMain;
    }).pipe(Effect.withSpan("DesktopWindow.activate")),
    handleBackendReady: Effect.fn("DesktopWindow.handleBackendReady")(function* (httpBaseUrl) {
      yield* logWindowInfo("backend ready", { url: httpBaseUrl.href });
      yield* ensureMain;
    }),
    flushMainWindowBounds: Effect.suspend(() => flushMainWindowBounds).pipe(
      Effect.withSpan("DesktopWindow.flushMainWindowBounds"),
    ),
    dispatchMenuAction: Effect.fn("DesktopWindow.dispatchMenuAction")(function* (action) {
      if (yield* Ref.get(desktopState.quitting)) return;
      const window = yield* ensureMain;
      if (Option.isNone(window) || window.value.isDestroyed()) return;
      const target = window.value;
      const dispatch = Effect.sync(() => {
        if (!target.isDestroyed()) target.webContents.send(MENU_ACTION_CHANNEL, action);
      }).pipe(Effect.andThen(revealMain(target)));
      if (target.webContents.isLoadingMainFrame()) {
        target.webContents.once("did-finish-load", () => void runPromise(dispatch));
        return;
      }
      yield* dispatch;
    }),
    syncAppearance: Effect.gen(function* () {
      const shouldUseDarkColors = yield* electronTheme.shouldUseDarkColors;
      const window = yield* electronWindow.main;
      if (Option.isNone(window) || window.value.isDestroyed()) return;
      window.value.setBackgroundColor(windowBackgroundColor(shouldUseDarkColors));
    }).pipe(Effect.withSpan("DesktopWindow.syncAppearance")),
  });
});

export const layer = Layer.effect(DesktopWindow, make);
