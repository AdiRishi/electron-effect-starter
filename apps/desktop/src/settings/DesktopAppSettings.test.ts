import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopAppSettings from "./DesktopAppSettings.ts";

const DesktopSettingsPatch = Schema.Struct({
  mainWindowBounds: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        x: Schema.Number,
        y: Schema.Number,
        width: Schema.Number,
        height: Schema.Number,
      }),
    ),
  ),
  mainWindowMaximized: Schema.optionalKey(Schema.Boolean),
  themePreference: Schema.optionalKey(Schema.Literals(["system", "light", "dark"])),
});

const decodeDesktopSettingsPatch = Schema.decodeEffect(Schema.fromJsonString(DesktopSettingsPatch));
const encodeDesktopSettingsPatch = Schema.encodeEffect(Schema.fromJsonString(DesktopSettingsPatch));

function layerEnvironment(baseDir: string) {
  return DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: baseDir,
    platform: "darwin",
    appVersion: "0.0.17",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    electronVersion: "45.0.0",
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({ STARTER_HOME: baseDir })),
    ),
  );
}

const withSettings = <A, E, R>(
  effect: Effect.Effect<
    A,
    E,
    R | DesktopAppSettings.DesktopAppSettings | DesktopEnvironment.DesktopEnvironment
  >,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "starter-desktop-settings-test-",
    });
    return yield* effect.pipe(
      Effect.provide(
        DesktopAppSettings.layer.pipe(
          Layer.provideMerge(layerEnvironment(baseDir)),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

function writeSettingsPatch(patch: typeof DesktopSettingsPatch.Type) {
  return Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const fileSystem = yield* FileSystem.FileSystem;
    const encoded = yield* encodeDesktopSettingsPatch(patch);
    yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
    yield* fileSystem.writeFileString(environment.desktopSettingsPath, `${encoded}\n`);
  });
}

describe("DesktopSettings", () => {
  it.effect("falls back to defaults when the settings file is malformed", () =>
    withSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(environment.desktopSettingsPath, "{not-json");

        assert.deepEqual(yield* settings.load, {
          mainWindowBounds: null,
          mainWindowMaximized: false,
          themePreference: "system",
        } satisfies DesktopAppSettings.DesktopSettings);
      }),
    ),
  );

  it.effect("keeps saved preferences when a read fails before a bounds save", () =>
    withSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        yield* writeSettingsPatch({ themePreference: "dark" });
        const cause = PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: "readFileString",
          pathOrDescriptor: environment.desktopSettingsPath,
        });
        let failRead = true;
        const settings = yield* DesktopAppSettings.DesktopAppSettings.pipe(
          Effect.provide(
            DesktopAppSettings.layer.pipe(
              Layer.provide(
                Layer.succeed(
                  FileSystem.FileSystem,
                  FileSystem.FileSystem.of({
                    ...fileSystem,
                    readFileString: (path) =>
                      Effect.suspend(() => {
                        if (failRead && path === environment.desktopSettingsPath) {
                          failRead = false;
                          return Effect.fail(cause);
                        }
                        return fileSystem.readFileString(path);
                      }),
                  }),
                ),
              ),
            ),
          ),
        );

        yield* Effect.exit(settings.load);
        yield* Effect.exit(
          settings.setMainWindowBounds({ x: 10, y: 20, width: 900, height: 600 }, false),
        );

        const persisted = yield* decodeDesktopSettingsPatch(
          yield* fileSystem.readFileString(environment.desktopSettingsPath),
        );
        assert.equal(persisted.themePreference, "dark");
      }),
    ),
  );

  it.effect("keeps the other saved values when one value in the file is unreadable", () =>
    withSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(
          environment.desktopSettingsPath,
          `{ "themePreference": "dark", "mainWindowBounds": "tailnet" }\n`,
        );

        assert.equal((yield* settings.load).themePreference, "dark");
        yield* settings.setMainWindowBounds({ x: 10, y: 20, width: 800, height: 600 }, false);
        assert.include(
          yield* fileSystem.readFileString(environment.desktopSettingsPath),
          `"themePreference":"dark"`,
        );
      }),
    ),
  );

  it.effect("persists sparse desktop settings documents", () =>
    withSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;

        yield* settings.setMainWindowBounds({ x: -1200, y: 40, width: 400, height: 360 }, true);
        yield* settings.setThemePreference("dark");

        const persisted = yield* decodeDesktopSettingsPatch(
          yield* fileSystem.readFileString(environment.desktopSettingsPath),
        );
        assert.deepEqual(persisted, {
          mainWindowBounds: { x: -1200, y: 40, width: 400, height: 360 },
          mainWindowMaximized: true,
          themePreference: "dark",
        } satisfies typeof DesktopSettingsPatch.Type);

        const restored = yield* Effect.gen(function* () {
          const freshSettings = yield* DesktopAppSettings.DesktopAppSettings;
          return yield* freshSettings.load;
        }).pipe(Effect.provide(DesktopAppSettings.layer));
        assert.deepEqual(restored.mainWindowBounds, persisted.mainWindowBounds);
        assert.isTrue(restored.mainWindowMaximized);
      }),
    ),
  );
});
