import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopUserData from "./DesktopUserData.ts";

/**
 * Owns the profile lock. Its layer runs before Electron emits ready: the lock, the user data
 * path and the GPU cache reset must all happen first, and a second instance exits there.
 */
export class DesktopSingleInstance extends Context.Service<
  DesktopSingleInstance,
  {
    /** Replays queued activations and reveals the main window for each later one. */
    readonly configure: Effect.Effect<
      void,
      never,
      ElectronApp.ElectronApp | ElectronWindow.ElectronWindow | Scope.Scope
    >;
  }
>()("@starter/desktop/app/DesktopSingleInstance") {}

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronApp = yield* ElectronApp.ElectronApp;
  const userDataPath = DesktopUserData.resolveUserDataPath({
    appDataDirectory: environment.appDataDirectory,
    isDevelopment: environment.isDevelopment,
    join: environment.path.join,
  });
  yield* electronApp.setPath("userData", userDataPath);
  // Interrupt before the runtime builds further, because quit only completes asynchronously.
  if (!(yield* electronApp.requestSingleInstanceLock)) {
    yield* electronApp.quit;
    return yield* Effect.interrupt;
  }
  // Chromium opens these caches at the first event-loop turn, before ready.
  yield* DesktopUserData.clearStaleGpuCaches({
    userDataPath,
    electronVersion: environment.electronVersion,
  });

  let pendingActivations = 0;
  let activate = () => {
    pendingActivations += 1;
  };
  yield* electronApp.on("second-instance", () => {
    activate();
  });
  // macOS delivers a launch link through open-url, which can fire before configure runs.
  yield* electronApp.on("open-url", (event) => {
    event.preventDefault();
    activate();
  });

  return DesktopSingleInstance.of({
    configure: Effect.gen(function* () {
      const electronWindow = yield* ElectronWindow.ElectronWindow;
      const context = yield* Effect.context<ElectronWindow.ElectronWindow>();
      const runFork = Effect.runForkWith(context);
      const revealMain = Effect.gen(function* () {
        const mainWindow = yield* electronWindow.currentMainOrFirst;
        if (Option.isSome(mainWindow)) yield* electronWindow.reveal(mainWindow.value);
      }).pipe(Effect.withSpan("desktop.singleInstance.reveal"));
      activate = () => {
        runFork(revealMain);
      };
      if (pendingActivations > 0) {
        pendingActivations = 0;
        yield* revealMain;
      }
    }).pipe(Effect.withSpan("desktop.singleInstance.configure")),
  });
});

export const layer = Layer.effect(DesktopSingleInstance, make);
