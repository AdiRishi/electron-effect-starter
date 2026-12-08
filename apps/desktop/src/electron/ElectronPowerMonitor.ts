import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";

import * as Electron from "electron";

export type ElectronPowerEvent = "suspend" | "resume" | "lock-screen" | "unlock-screen";

export class ElectronPowerMonitor extends Context.Service<
  ElectronPowerMonitor,
  {
    readonly on: (
      eventName: ElectronPowerEvent,
      listener: () => void,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@starter/desktop/electron/ElectronPowerMonitor") {}

const make = ElectronPowerMonitor.of({
  on: Effect.fn("ElectronPowerMonitor.on")(function (eventName, listener) {
    const emitter: NodeJS.EventEmitter = Electron.powerMonitor;
    return Effect.acquireRelease(
      Effect.sync(() => {
        emitter.on(eventName, listener);
      }),
      () =>
        Effect.sync(() => {
          emitter.removeListener(eventName, listener);
        }),
    );
  }),
});

export const layer = Layer.succeed(ElectronPowerMonitor, make);
