import * as HostProcess from "@starter/shared/HostProcess";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as Electron from "electron";

const ElectronWindowOperation = Schema.Literals([
  "create-window",
  "list-windows",
  "get-focused-window",
  "inspect-window",
  "reveal-window",
  "send-window-message",
  "destroy-window",
]);

export class ElectronWindowOperationError extends Schema.TaggedError<
  ElectronWindowOperationError,
  { readonly brand: unique symbol }
>()("ElectronWindowOperationError", {
  operation: ElectronWindowOperation,
  platform: Schema.String,
  windowId: Schema.NullOr(Schema.Number),
  channel: Schema.NullOr(Schema.String),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    const window = this.windowId === null ? "" : ` for window ${this.windowId}`;
    const channel = this.channel === null ? "" : ` on channel "${this.channel}"`;
    return `Electron window operation "${this.operation}" failed${window}${channel} on ${this.platform}.`;
  }
}

export class ElectronWindow extends Context.Service<
  ElectronWindow,
  {
    /** Auxiliary windows are never returned as the main-or-first fallback. */
    readonly create: (
      options: Electron.BrowserWindowConstructorOptions,
      behavior?: { readonly auxiliary?: boolean },
    ) => Effect.Effect<Electron.BrowserWindow, ElectronWindowOperationError>;
    readonly main: Effect.Effect<Option.Option<Electron.BrowserWindow>>;
    readonly currentMainOrFirst: Effect.Effect<Option.Option<Electron.BrowserWindow>>;
    readonly focusedMainOrFirst: Effect.Effect<Option.Option<Electron.BrowserWindow>>;
    readonly setMain: (window: Electron.BrowserWindow) => Effect.Effect<void>;
    readonly clearMain: (window: Option.Option<Electron.BrowserWindow>) => Effect.Effect<void>;
    readonly reveal: (window: Electron.BrowserWindow) => Effect.Effect<void>;
    readonly sendAll: (channel: string, ...args: ReadonlyArray<unknown>) => Effect.Effect<void>;
    readonly destroyAll: Effect.Effect<void>;
  }
>()("@starter/desktop/electron/ElectronWindow") {}

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const mainWindowRef = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
  const auxiliaryWindows = new WeakSet<Electron.BrowserWindow>();

  const operationError = (
    operation: typeof ElectronWindowOperation.Type,
    cause: unknown,
    window: Electron.BrowserWindow | null = null,
    channel: string | null = null,
  ) =>
    new ElectronWindowOperationError({
      operation,
      platform,
      windowId: window?.id ?? null,
      channel,
      cause,
    });

  const listWindows = Effect.try({
    try: () => Electron.BrowserWindow.getAllWindows(),
    catch: (cause) => operationError("list-windows", cause),
  }).pipe(Effect.orDie);

  const isWindowDestroyed = (window: Electron.BrowserWindow) =>
    Effect.try({
      try: () => window.isDestroyed(),
      catch: (cause) => operationError("inspect-window", cause, window),
    }).pipe(Effect.orDie);

  const liveMain = Effect.gen(function* () {
    const main = yield* Ref.get(mainWindowRef);
    if (Option.isNone(main) || (yield* isWindowDestroyed(main.value))) {
      return Option.none<Electron.BrowserWindow>();
    }
    return main;
  });

  const currentMainOrFirst = Effect.gen(function* () {
    const main = yield* liveMain;
    if (Option.isSome(main)) return main;
    const first = Option.fromNullishOr(
      (yield* listWindows).find((window) => !auxiliaryWindows.has(window)),
    );
    if (Option.isNone(first) || (yield* isWindowDestroyed(first.value))) {
      return Option.none<Electron.BrowserWindow>();
    }
    return first;
  });

  const focusedMainOrFirst = Effect.gen(function* () {
    const focused = yield* Effect.try({
      try: () => Option.fromNullishOr(Electron.BrowserWindow.getFocusedWindow()),
      catch: (cause) => operationError("get-focused-window", cause),
    }).pipe(Effect.orDie);
    if (Option.isSome(focused) && !(yield* isWindowDestroyed(focused.value))) {
      return focused;
    }
    return yield* currentMainOrFirst;
  });

  return ElectronWindow.of({
    create: Effect.fn("ElectronWindow.create")(function (options, behavior) {
      return Effect.try({
        try: () => {
          const window = new Electron.BrowserWindow(options);
          if (behavior?.auxiliary === true) auxiliaryWindows.add(window);
          return window;
        },
        catch: (cause) => operationError("create-window", cause),
      });
    }),
    main: liveMain,
    currentMainOrFirst,
    focusedMainOrFirst,
    setMain: Effect.fn("ElectronWindow.setMain")(function (window) {
      return Ref.set(mainWindowRef, Option.some(window));
    }),
    clearMain: Effect.fn("ElectronWindow.clearMain")(function (window) {
      return Ref.update(mainWindowRef, (current) =>
        Option.isSome(current) && Option.isSome(window) && current.value !== window.value
          ? current
          : Option.none(),
      );
    }),
    reveal: Effect.fn("ElectronWindow.reveal")(function (window) {
      return Effect.try({
        try: () => {
          if (window.isDestroyed()) return;
          if (window.isMinimized()) window.restore();
          if (!window.isVisible()) window.show();
          if (platform === "darwin") Electron.app.focus({ steal: true });
          window.focus();
        },
        catch: (cause) => operationError("reveal-window", cause, window),
      }).pipe(Effect.orDie);
    }),
    // Streamed updates broadcast often; a span per broadcast would only add noise.
    sendAll: Effect.fnUntraced(function* (channel, ...args) {
      for (const window of yield* listWindows) {
        if (yield* isWindowDestroyed(window)) continue;
        yield* Effect.try({
          try: () => window.webContents.send(channel, ...args),
          catch: (cause) => operationError("send-window-message", cause, window, channel),
        }).pipe(Effect.orDie);
      }
    }),
    destroyAll: Effect.gen(function* () {
      let firstFailure: Cause.Cause<never> | undefined;
      for (const window of yield* listWindows) {
        const exit = yield* Effect.exit(
          Effect.try({
            try: () => window.destroy(),
            catch: (cause) => operationError("destroy-window", cause, window),
          }).pipe(Effect.orDie),
        );
        if (Exit.isFailure(exit)) firstFailure ??= exit.cause;
      }
      if (firstFailure !== undefined) {
        return yield* Effect.failCause(firstFailure);
      }
    }),
  });
});

export const layer = Layer.effect(ElectronWindow, make);
