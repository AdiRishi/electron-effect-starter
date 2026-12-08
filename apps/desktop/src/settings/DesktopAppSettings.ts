import {
  DesktopThemePreference,
  DesktopUpdateChannel,
  type DesktopThemePreference as DesktopThemePreferenceValue,
  type DesktopUpdateChannel as DesktopUpdateChannelValue,
} from "@starter/contracts";
import { writeFileStringAtomically } from "@starter/shared/atomicWrite";
import { fromLenientJson } from "@starter/shared/schemaJson";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";

export const MIN_MAIN_WINDOW_SIZE = {
  width: 400,
  height: 360,
} as const;
export const DEFAULT_MAIN_WINDOW_SIZE = {
  width: 1100,
  height: 780,
} as const;

export const DesktopWindowBoundsSchema = Schema.Struct({
  x: Schema.Int,
  y: Schema.Int,
  width: Schema.Int.check(Schema.isGreaterThanOrEqualTo(MIN_MAIN_WINDOW_SIZE.width)),
  height: Schema.Int.check(Schema.isGreaterThanOrEqualTo(MIN_MAIN_WINDOW_SIZE.height)),
});
export type DesktopWindowBounds = typeof DesktopWindowBoundsSchema.Type;

export interface DesktopSettings {
  readonly mainWindowBounds: DesktopWindowBounds | null;
  readonly mainWindowMaximized: boolean;
  readonly themePreference: DesktopThemePreferenceValue;
  readonly updateChannel: DesktopUpdateChannelValue;
  readonly updateChannelConfiguredByUser: boolean;
}

export interface DesktopSettingsChange {
  readonly settings: DesktopSettings;
  readonly changed: boolean;
}

export const DEFAULT_DESKTOP_SETTINGS: DesktopSettings = {
  mainWindowBounds: null,
  mainWindowMaximized: false,
  themePreference: "system",
  updateChannel: "latest",
  updateChannelConfiguredByUser: false,
};

/** A prerelease build follows the prerelease channel until the user picks one. */
export const defaultUpdateChannelFor = (appVersion: string): DesktopUpdateChannelValue =>
  appVersion.includes("-") ? "prerelease" : "latest";

export function resolveDefaultDesktopSettings(appVersion: string): DesktopSettings {
  return { ...DEFAULT_DESKTOP_SETTINGS, updateChannel: defaultUpdateChannelFor(appVersion) };
}

// A value this build cannot read drops only its own key, so the rest of the file
// still loads and is written back instead of every setting resetting to defaults.
const optionalReadableKey = <S extends Schema.Top>(schema: S) =>
  Schema.optionalKey(schema.pipe(Schema.catchDecoding(() => Effect.succeedNone)));

const DesktopSettingsDocument = Schema.Struct({
  mainWindowBounds: optionalReadableKey(Schema.NullOr(DesktopWindowBoundsSchema)),
  mainWindowMaximized: optionalReadableKey(Schema.Boolean),
  themePreference: optionalReadableKey(DesktopThemePreference),
  updateChannel: optionalReadableKey(DesktopUpdateChannel),
  updateChannelConfiguredByUser: optionalReadableKey(Schema.Boolean),
});
type DesktopSettingsDocument = typeof DesktopSettingsDocument.Type;

const DesktopSettingsJson = fromLenientJson(DesktopSettingsDocument);
const decodeDesktopSettingsJson = Schema.decodeEffect(DesktopSettingsJson);
const encodeDesktopSettingsJson = Schema.encodeEffect(DesktopSettingsJson);
const decodeDesktopWindowBounds = Schema.decodeUnknownOption(DesktopWindowBoundsSchema);
const desktopWindowBoundsEquivalence = Schema.toEquivalence(DesktopWindowBoundsSchema);

export function normalizeMainWindowBounds(value: unknown): DesktopWindowBounds | null {
  return Option.getOrNull(decodeDesktopWindowBounds(value));
}

function normalizeDesktopSettingsDocument(
  parsed: DesktopSettingsDocument,
  appVersion: string,
): DesktopSettings {
  const defaults = resolveDefaultDesktopSettings(appVersion);
  const mainWindowBounds = parsed.mainWindowBounds ?? null;
  const updateChannelConfiguredByUser = parsed.updateChannelConfiguredByUser === true;
  return {
    mainWindowBounds,
    mainWindowMaximized: mainWindowBounds !== null && parsed.mainWindowMaximized === true,
    themePreference: parsed.themePreference ?? defaults.themePreference,
    updateChannel: updateChannelConfiguredByUser
      ? (parsed.updateChannel ?? defaults.updateChannel)
      : defaults.updateChannel,
    updateChannelConfiguredByUser,
  };
}

// Only values that differ from the defaults are written, so a default change reaches old files.
function toDesktopSettingsDocument(
  settings: DesktopSettings,
  defaults: DesktopSettings,
): DesktopSettingsDocument {
  return {
    ...(settings.mainWindowBounds === null
      ? {}
      : {
          mainWindowBounds: settings.mainWindowBounds,
          mainWindowMaximized: settings.mainWindowMaximized,
        }),
    ...(settings.themePreference === defaults.themePreference
      ? {}
      : { themePreference: settings.themePreference }),
    ...(settings.updateChannelConfiguredByUser
      ? { updateChannel: settings.updateChannel, updateChannelConfiguredByUser: true }
      : {}),
  };
}

export class DesktopSettingsWriteError extends Schema.TaggedError<DesktopSettingsWriteError>()(
  "DesktopSettingsWriteError",
  {
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop settings write failed at ${this.path}.`;
  }
}

export class DesktopAppSettings extends Context.Service<
  DesktopAppSettings,
  {
    readonly load: Effect.Effect<DesktopSettings>;
    readonly get: Effect.Effect<DesktopSettings>;
    readonly setMainWindowBounds: (
      bounds: DesktopWindowBounds,
      isMaximized: boolean,
    ) => Effect.Effect<DesktopSettingsChange, DesktopSettingsWriteError>;
    readonly setThemePreference: (
      preference: DesktopThemePreferenceValue,
    ) => Effect.Effect<DesktopSettingsChange, DesktopSettingsWriteError>;
    readonly setUpdateChannel: (
      channel: DesktopUpdateChannelValue,
    ) => Effect.Effect<DesktopSettingsChange, DesktopSettingsWriteError>;
  }
>()("@starter/desktop/settings/DesktopAppSettings") {}

function setMainWindowBounds(
  settings: DesktopSettings,
  bounds: DesktopWindowBounds,
  isMaximized: boolean,
): DesktopSettings {
  return settings.mainWindowBounds !== null &&
    desktopWindowBoundsEquivalence(settings.mainWindowBounds, bounds) &&
    settings.mainWindowMaximized === isMaximized
    ? settings
    : { ...settings, mainWindowBounds: bounds, mainWindowMaximized: isMaximized };
}

function setThemePreference(
  settings: DesktopSettings,
  themePreference: DesktopThemePreferenceValue,
): DesktopSettings {
  return settings.themePreference === themePreference ? settings : { ...settings, themePreference };
}

function setUpdateChannel(
  settings: DesktopSettings,
  updateChannel: DesktopUpdateChannelValue,
): DesktopSettings {
  return settings.updateChannel === updateChannel && settings.updateChannelConfiguredByUser
    ? settings
    : { ...settings, updateChannel, updateChannelConfiguredByUser: true };
}

// Fails only when the file may exist but could not be read; a missing file means defaults.
const readSettings = (
  fileSystem: FileSystem.FileSystem,
  settingsPath: string,
  appVersion: string,
): Effect.Effect<DesktopSettings, PlatformError.PlatformError> =>
  fileSystem.readFileString(settingsPath).pipe(
    Effect.asSome,
    Effect.catchIf(
      (cause) => cause.reason._tag === "NotFound",
      () => Effect.succeed(Option.none<string>()),
    ),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(resolveDefaultDesktopSettings(appVersion)),
        onSome: (raw) =>
          decodeDesktopSettingsJson(raw).pipe(
            Effect.map((parsed) => normalizeDesktopSettingsDocument(parsed, appVersion)),
            Effect.orElseSucceed(() => resolveDefaultDesktopSettings(appVersion)),
          ),
      }),
    ),
  );

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const defaults = resolveDefaultDesktopSettings(environment.appVersion);
  const settingsRef = yield* SynchronizedRef.make(defaults);
  // Writing over a settings file we could not read would erase the preferences it holds.
  const persistenceEnabled = yield* Ref.make(true);

  const write = (settings: DesktopSettings) =>
    encodeDesktopSettingsJson(toDesktopSettingsDocument(settings, defaults)).pipe(
      Effect.flatMap((encoded) =>
        writeFileStringAtomically({
          filePath: environment.desktopSettingsPath,
          contents: `${encoded}\n`,
        }),
      ),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) => new DesktopSettingsWriteError({ path: environment.desktopSettingsPath, cause }),
      ),
    );

  const persist = (update: (settings: DesktopSettings) => DesktopSettings) =>
    SynchronizedRef.modifyEffect(
      settingsRef,
      (
        settings,
      ): Effect.Effect<
        readonly [DesktopSettingsChange, DesktopSettings],
        DesktopSettingsWriteError
      > => {
        const nextSettings = update(settings);
        if (nextSettings === settings) {
          return Effect.succeed([{ settings, changed: false }, settings] as const);
        }
        return Ref.get(persistenceEnabled).pipe(
          Effect.flatMap((enabled) => (enabled ? write(nextSettings) : Effect.void)),
          Effect.as([{ settings: nextSettings, changed: true }, nextSettings] as const),
        );
      },
    );

  return DesktopAppSettings.of({
    get: SynchronizedRef.get(settingsRef),
    load: readSettings(fileSystem, environment.desktopSettingsPath, environment.appVersion).pipe(
      Effect.catch((cause) =>
        Effect.logWarning(
          "Could not read desktop settings; using defaults without saving changes.",
          cause,
        ).pipe(
          Effect.annotateLogs({ settingsPath: environment.desktopSettingsPath }),
          Effect.andThen(Ref.set(persistenceEnabled, false)),
          Effect.as(defaults),
        ),
      ),
      Effect.flatMap((settings) => SynchronizedRef.setAndGet(settingsRef, settings)),
      Effect.withSpan("DesktopAppSettings.load"),
    ),
    setMainWindowBounds: Effect.fn("DesktopAppSettings.setMainWindowBounds")(
      function (bounds, isMaximized) {
        return persist((settings) => setMainWindowBounds(settings, bounds, isMaximized));
      },
    ),
    setThemePreference: Effect.fn("DesktopAppSettings.setThemePreference")(function (preference) {
      return persist((settings) => setThemePreference(settings, preference));
    }),
    setUpdateChannel: Effect.fn("DesktopAppSettings.setUpdateChannel")(function (channel) {
      return persist((settings) => setUpdateChannel(settings, channel));
    }),
  });
});

export const layer = Layer.effect(DesktopAppSettings, make);

/** In-memory settings for tests of the services that read them. */
export const layerTest = (initialSettings: DesktopSettings = DEFAULT_DESKTOP_SETTINGS) =>
  Layer.effect(
    DesktopAppSettings,
    Effect.gen(function* () {
      const settingsRef = yield* SynchronizedRef.make(initialSettings);
      const update = (f: (settings: DesktopSettings) => DesktopSettings) =>
        SynchronizedRef.modify(settingsRef, (settings) => {
          const nextSettings = f(settings);
          return [{ settings: nextSettings, changed: nextSettings !== settings }, nextSettings];
        });
      return DesktopAppSettings.of({
        get: SynchronizedRef.get(settingsRef),
        load: SynchronizedRef.get(settingsRef),
        setMainWindowBounds: Effect.fn("DesktopAppSettings.setMainWindowBounds")(
          function (bounds, isMaximized) {
            return update((settings) => setMainWindowBounds(settings, bounds, isMaximized));
          },
        ),
        setThemePreference: Effect.fn("DesktopAppSettings.setThemePreference")(
          function (preference) {
            return update((settings) => setThemePreference(settings, preference));
          },
        ),
        setUpdateChannel: Effect.fn("DesktopAppSettings.setUpdateChannel")(function (channel) {
          return update((settings) => setUpdateChannel(settings, channel));
        }),
      });
    }),
  );
