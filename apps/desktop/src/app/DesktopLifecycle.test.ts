import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vitest";

vi.mock("electron", () => ({}));

import type * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopState from "./DesktopState.ts";

type AppListeners = {
  -readonly [K in keyof ElectronApp.ElectronAppEvents]?: ElectronApp.ElectronAppEvents[K];
};

interface AppEvents {
  readonly listeners: AppListeners;
  beforeQuitForUpdate: (() => void) | undefined;
}

const makeAppEvents = (): AppEvents => ({ listeners: {}, beforeQuitForUpdate: undefined });

const layerElectronApp = (
  events: AppEvents,
  input: {
    readonly quit?: Effect.Effect<void>;
    readonly exit?: (code: number) => Effect.Effect<void>;
  } = {},
) =>
  Layer.mock(ElectronApp.ElectronApp, {
    quit: input.quit ?? Effect.void,
    exit: input.exit ?? (() => Effect.void),
    onBeforeQuitForUpdate: (listener) =>
      Effect.sync(() => {
        events.beforeQuitForUpdate = listener;
      }),
    on: (eventName, listener) =>
      Effect.sync(() => {
        events.listeners[eventName] = listener;
      }),
  });

const layerElectronTheme = Layer.mock(ElectronTheme.ElectronTheme, {
  onUpdated: () => Effect.void,
});

const layerElectronWindow = (destroyAll: Effect.Effect<void> = Effect.void) =>
  Layer.mock(ElectronWindow.ElectronWindow, { destroyAll });

const layerDesktopWindow = (flushMainWindowBounds: Effect.Effect<void> = Effect.void) =>
  Layer.mock(DesktopWindow.DesktopWindow, { flushMainWindowBounds });

// macOS keeps the test away from process signal and AppImage exit handling.
const layerEnvironment = DesktopEnvironment.layer({
  dirname: "/app/apps/desktop/dist-electron",
  homeDirectory: "/home/user",
  platform: "darwin",
  appVersion: "1.0.0",
  appPath: "/app",
  isPackaged: true,
  resourcesPath: "/app/resources",
  electronVersion: "45.0.0",
}).pipe(Layer.provide(Layer.mergeAll(Path.layer, DesktopConfig.layerTest({}))));

const quitEvent = (onPrevent: () => void = () => undefined) =>
  // Electron.Event carries only preventDefault for these handlers.
  ({ preventDefault: onPrevent }) as Electron.Event;

describe("DesktopLifecycle", () => {
  it.effect("lets the updater's own quit proceed after destroying windows", () => {
    const events = makeAppEvents();
    let windowsDestroyed = false;
    const layer = DesktopLifecycle.layer.pipe(
      Layer.provideMerge(layerElectronApp(events)),
      Layer.provideMerge(layerElectronTheme),
      Layer.provideMerge(
        layerElectronWindow(
          Effect.sync(() => {
            windowsDestroyed = true;
          }),
        ),
      ),
      Layer.provideMerge(layerDesktopWindow()),
      Layer.provideMerge(layerEnvironment),
      Layer.provideMerge(DesktopShutdown.layer),
      Layer.provideMerge(DesktopState.layer),
    );

    return Effect.gen(function* () {
      const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
      yield* lifecycle.register;

      events.beforeQuitForUpdate?.();
      let prevented = false;
      events.listeners["before-quit"]?.(
        quitEvent(() => {
          prevented = true;
        }),
      );
      yield* Effect.yieldNow;

      assert.isFalse(prevented, "cancelling this quit stops the updater from relaunching");
      assert.isTrue(windowsDestroyed);
      const state = yield* DesktopState.DesktopState;
      assert.isTrue(yield* Ref.get(state.quitting));
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("saves bounds and destroys windows before shutdown, then quits after it", () =>
    Effect.gen(function* () {
      const events = makeAppEvents();
      const shutdownRequested = yield* Deferred.make<void>();
      const shutdownComplete = yield* Deferred.make<void>();
      const quitRequested = yield* Deferred.make<void>();
      const order: Array<string> = [];

      const layerDesktopShutdown = Layer.succeed(DesktopShutdown.DesktopShutdown, {
        request: Effect.sync(() => void order.push("request")).pipe(
          Effect.andThen(Deferred.succeed(shutdownRequested, undefined)),
          Effect.asVoid,
        ),
        awaitRequest: Deferred.await(shutdownRequested),
        markComplete: Deferred.succeed(shutdownComplete, undefined).pipe(Effect.asVoid),
        awaitComplete: Deferred.await(shutdownComplete),
        isComplete: Deferred.isDone(shutdownComplete),
      });

      const layer = DesktopLifecycle.layer.pipe(
        Layer.provideMerge(
          layerElectronApp(events, {
            quit: Effect.sync(() => void order.push("quit")).pipe(
              Effect.andThen(Deferred.succeed(quitRequested, undefined)),
              Effect.asVoid,
            ),
          }),
        ),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerElectronWindow(Effect.sync(() => void order.push("destroy")))),
        Layer.provideMerge(layerDesktopWindow(Effect.sync(() => void order.push("flush")))),
        Layer.provideMerge(layerEnvironment),
        Layer.provideMerge(layerDesktopShutdown),
        Layer.provideMerge(DesktopState.layer),
      );

      yield* Effect.gen(function* () {
        const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
        yield* lifecycle.register;

        events.listeners["before-quit"]?.(quitEvent());
        yield* Deferred.await(shutdownRequested);
        const beforeCompletion = [...order];
        yield* Deferred.succeed(shutdownComplete, undefined);
        yield* Deferred.await(quitRequested);

        assert.deepStrictEqual(beforeCompletion, ["flush", "destroy", "request"]);
        assert.deepStrictEqual(order, ["flush", "destroy", "request", "quit"]);
      }).pipe(Effect.scoped, Effect.provide(layer));
    }),
  );

  it.effect("exits on a repeated quit only once shutdown has stalled", () => {
    const events = makeAppEvents();
    const exitCodes: Array<number> = [];
    const layer = DesktopLifecycle.layer.pipe(
      Layer.provideMerge(
        layerElectronApp(events, {
          exit: (code) => Effect.sync(() => void exitCodes.push(code)),
        }),
      ),
      Layer.provideMerge(layerElectronTheme),
      Layer.provideMerge(layerElectronWindow()),
      Layer.provideMerge(layerDesktopWindow()),
      Layer.provideMerge(layerEnvironment),
      // Nothing marks this shutdown complete, so it stays pending.
      Layer.provideMerge(DesktopShutdown.layer),
      Layer.provideMerge(DesktopState.layer),
    );

    return Effect.gen(function* () {
      const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
      yield* lifecycle.register;

      let prevented = 0;
      const event = quitEvent(() => {
        prevented += 1;
      });
      const beforeQuit = events.listeners["before-quit"];
      assert.isDefined(beforeQuit);

      beforeQuit(event);
      yield* Effect.yieldNow;
      beforeQuit(event);
      yield* TestClock.adjust("9999 millis");
      beforeQuit(event);
      yield* Effect.yieldNow;
      assert.deepStrictEqual(exitCodes, [], "a repeat before the threshold keeps waiting");

      yield* TestClock.adjust("1 millis");
      beforeQuit(event);
      yield* Effect.yieldNow;

      assert.deepStrictEqual(exitCodes, [0]);
      assert.strictEqual(prevented, 4);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });
});
