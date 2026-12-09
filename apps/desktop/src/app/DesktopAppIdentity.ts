import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as DesktopAssets from "./DesktopAssets.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

export class DesktopAppIdentity extends Context.Service<
  DesktopAppIdentity,
  {
    readonly configure: Effect.Effect<void>;
  }
>()("@starter/desktop/app/DesktopAppIdentity") {}

const make = Effect.gen(function* () {
  const assets = yield* DesktopAssets.DesktopAssets;
  const electronApp = yield* ElectronApp.ElectronApp;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;

  const configure = Effect.gen(function* () {
    yield* electronApp.setName(DesktopEnvironment.resolveAppName(environment.isDevelopment));
    yield* electronApp.setAboutPanelOptions({
      applicationName: environment.displayName,
      applicationVersion: environment.appVersion,
    });
    if (environment.platform === "win32") {
      yield* electronApp.setAppUserModelId(environment.appUserModelId);
    }
    // Packaged bundles carry their icon in Info.plist; setting it again overrides a custom icon.
    if (environment.platform === "darwin" && !environment.isPackaged) {
      yield* Option.match(assets.iconPaths.png, {
        onNone: () => Effect.void,
        onSome: electronApp.setDockIcon,
      });
    }
  }).pipe(Effect.withSpan("desktop.appIdentity.configure"));

  return DesktopAppIdentity.of({ configure });
});

export const layer = Layer.effect(DesktopAppIdentity, make);
