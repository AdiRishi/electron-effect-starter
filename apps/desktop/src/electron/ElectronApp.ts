import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as Electron from "electron";

export interface ElectronAppMetadata {
  readonly appVersion: string;
  readonly appPath: string;
  readonly isPackaged: boolean;
  readonly resourcesPath: string;
  readonly electronVersion: string;
}

export interface ElectronAppEvents {
  readonly "before-quit": (event: Electron.Event) => void;
  readonly activate: () => void;
  readonly "window-all-closed": () => void;
  readonly "browser-window-created": (
    event: Electron.Event,
    window: Electron.BrowserWindow,
  ) => void;
  readonly "second-instance": (
    event: Electron.Event,
    argv: ReadonlyArray<string>,
    workingDirectory: string,
  ) => void;
}

export class ElectronAppMetadataReadError extends Schema.TaggedError<
  ElectronAppMetadataReadError,
  { readonly brand: unique symbol }
>()("ElectronAppMetadataReadError", {
  property: Schema.Literals(["app-version", "app-path"]),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to read Electron app metadata property "${this.property}".`;
  }
}

export class ElectronAppWhenReadyError extends Schema.TaggedError<
  ElectronAppWhenReadyError,
  { readonly brand: unique symbol }
>()("ElectronAppWhenReadyError", {
  isPackaged: Schema.Boolean,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to wait for the Electron app to become ready (packaged: ${this.isPackaged}).`;
  }
}

export class ElectronApp extends Context.Service<
  ElectronApp,
  {
    readonly metadata: Effect.Effect<ElectronAppMetadata, ElectronAppMetadataReadError>;
    readonly name: Effect.Effect<string>;
    readonly preferredSystemLanguages: Effect.Effect<ReadonlyArray<string>>;
    readonly whenReady: Effect.Effect<void, ElectronAppWhenReadyError>;
    readonly requestSingleInstanceLock: Effect.Effect<boolean>;
    readonly quit: Effect.Effect<void>;
    readonly exit: (code: number) => Effect.Effect<void>;
    readonly setPath: (
      name: Parameters<Electron.App["setPath"]>[0],
      path: string,
    ) => Effect.Effect<void>;
    readonly setName: (name: string) => Effect.Effect<void>;
    readonly setAboutPanelOptions: (
      options: Electron.AboutPanelOptionsOptions,
    ) => Effect.Effect<void>;
    readonly setAppUserModelId: (id: string) => Effect.Effect<void>;
    readonly setDockIcon: (iconPath: string) => Effect.Effect<void>;
    readonly onBeforeQuitForUpdate: (
      listener: () => void,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly on: <K extends keyof ElectronAppEvents>(
      eventName: K,
      listener: ElectronAppEvents[K],
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@starter/desktop/electron/ElectronApp") {}

type EmitterListener = Parameters<NodeJS.EventEmitter["on"]>[1];

const scopedListener = (
  emitter: NodeJS.EventEmitter,
  eventName: string,
  listener: EmitterListener,
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => {
      emitter.on(eventName, listener);
    }),
    () =>
      Effect.sync(() => {
        emitter.removeListener(eventName, listener);
      }),
  );

const make = ElectronApp.of({
  metadata: Effect.gen(function* () {
    const appVersion = yield* Effect.try({
      try: () => Electron.app.getVersion(),
      catch: (cause) => new ElectronAppMetadataReadError({ property: "app-version", cause }),
    });
    const appPath = yield* Effect.try({
      try: () => Electron.app.getAppPath(),
      catch: (cause) => new ElectronAppMetadataReadError({ property: "app-path", cause }),
    });

    return {
      appVersion,
      appPath,
      isPackaged: Electron.app.isPackaged,
      resourcesPath: process.resourcesPath,
      electronVersion: process.versions.electron ?? "unknown",
    };
  }),
  name: Effect.sync(() => Electron.app.name),
  preferredSystemLanguages: Effect.sync(() => Electron.app.getPreferredSystemLanguages()),
  whenReady: Effect.suspend(() => {
    const isPackaged = Electron.app.isPackaged;
    return Effect.tryPromise({
      try: () => Electron.app.whenReady(),
      catch: (cause) => new ElectronAppWhenReadyError({ isPackaged, cause }),
    });
  }),
  requestSingleInstanceLock: Effect.sync(() => Electron.app.requestSingleInstanceLock()),
  quit: Effect.sync(() => {
    Electron.app.quit();
  }),
  exit: Effect.fn("ElectronApp.exit")(function (code) {
    return Effect.sync(() => {
      Electron.app.exit(code);
    });
  }),
  setPath: Effect.fn("ElectronApp.setPath")(function (name, path) {
    return Effect.sync(() => {
      Electron.app.setPath(name, path);
    });
  }),
  setName: Effect.fn("ElectronApp.setName")(function (name) {
    return Effect.sync(() => {
      Electron.app.setName(name);
    });
  }),
  setAboutPanelOptions: Effect.fn("ElectronApp.setAboutPanelOptions")(function (options) {
    return Effect.sync(() => {
      Electron.app.setAboutPanelOptions(options);
    });
  }),
  setAppUserModelId: Effect.fn("ElectronApp.setAppUserModelId")(function (id) {
    return Effect.sync(() => {
      Electron.app.setAppUserModelId(id);
    });
  }),
  setDockIcon: Effect.fn("ElectronApp.setDockIcon")(function (iconPath) {
    return Effect.sync(() => {
      Electron.app.dock?.setIcon(iconPath);
    });
  }),
  onBeforeQuitForUpdate: Effect.fn("ElectronApp.onBeforeQuitForUpdate")(function (listener) {
    return scopedListener(Electron.autoUpdater, "before-quit-for-update", listener);
  }),
  on: Effect.fn("ElectronApp.on")(function (eventName, listener) {
    return scopedListener(Electron.app, eventName, listener);
  }),
});

export const layer = Layer.succeed(ElectronApp, make);
