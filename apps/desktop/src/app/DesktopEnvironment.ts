import type { OtlpProtocol } from "@starter/shared/observability";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as DesktopConfig from "./DesktopConfig.ts";
import { resolveDesktopBaseDir, resolveDesktopStateDir } from "./DesktopStatePaths.ts";

const APP_DISPLAY_NAME = "Electron Effect Starter";
const APP_USER_MODEL_ID = "com.example.electron-effect-starter";

export const resolveLinuxDesktopEntryName = (isDevelopment: boolean): string =>
  isDevelopment
    ? "com.example.electron-effect-starter.Development.desktop"
    : "com.example.electron-effect-starter.desktop";

export const resolveDisplayName = (isDevelopment: boolean): string =>
  isDevelopment ? `${APP_DISPLAY_NAME} (Dev)` : APP_DISPLAY_NAME;

// Electron strips spaces but keeps parentheses in its User-Agent token, which makes it invalid.
export const resolveAppName = (isDevelopment: boolean): string =>
  isDevelopment ? `${APP_DISPLAY_NAME} Dev` : APP_DISPLAY_NAME;

export interface MakeDesktopEnvironmentInput {
  readonly dirname: string;
  readonly homeDirectory: string;
  readonly platform: NodeJS.Platform;
  readonly appVersion: string;
  readonly appPath: string;
  readonly isPackaged: boolean;
  readonly resourcesPath: string;
  readonly electronVersion: string;
}

export class DesktopEnvironment extends Context.Service<
  DesktopEnvironment,
  {
    readonly path: Path.Path;
    readonly dirname: string;
    readonly platform: NodeJS.Platform;
    readonly isPackaged: boolean;
    readonly isDevelopment: boolean;
    readonly appVersion: string;
    readonly electronVersion: string;
    readonly appPath: string;
    readonly resourcesPath: string;
    readonly homeDirectory: string;
    readonly appDataDirectory: string;
    readonly baseDir: string;
    readonly stateDir: string;
    readonly desktopSettingsPath: string;
    readonly logDir: string;
    readonly rootDir: string;
    readonly appRoot: string;
    readonly backendEntryPath: string;
    readonly backendCwd: string;
    readonly clientAssetsDir: string;
    readonly preloadPath: string;
    readonly compileCachePath: string;
    readonly appUpdateYmlPath: string;
    readonly devServerUrl: Option.Option<URL>;
    readonly configuredBackendPort: Option.Option<number>;
    readonly appImagePath: Option.Option<string>;
    readonly otlpTracesUrl: Option.Option<string>;
    readonly otlpExportIntervalMs: number;
    readonly otlpHeaders: Option.Option<Record<string, string>>;
    readonly otlpProtocol: OtlpProtocol;
    readonly displayName: string;
    readonly appUserModelId: string;
    readonly linuxDesktopEntryName: string;
    readonly resolveResourcePathCandidates: (fileName: string) => ReadonlyArray<string>;
  }
>()("@starter/desktop/app/DesktopEnvironment") {}

const make = Effect.fn("desktop.environment.make")(function* (
  input: MakeDesktopEnvironmentInput,
): Effect.fn.Return<DesktopEnvironment["Service"], Config.ConfigError, Path.Path> {
  const path = yield* Path.Path;
  const config = yield* DesktopConfig.DesktopConfig;
  const homeDirectory = input.homeDirectory;
  const isDevelopment = Option.isSome(config.devServerUrl);
  const appDataDirectory =
    input.platform === "win32"
      ? Option.getOrElse(config.appDataDirectory, () =>
          path.join(homeDirectory, "AppData", "Roaming"),
        )
      : input.platform === "darwin"
        ? path.join(homeDirectory, "Library", "Application Support")
        : Option.getOrElse(config.xdgConfigHome, () => path.join(homeDirectory, ".config"));
  const baseDir = resolveDesktopBaseDir({
    homeDirectory,
    joinPath: path.join,
    starterHome: config.starterHome,
  });
  const stateDir = resolveDesktopStateDir({
    baseDir,
    isDevelopment,
    joinPath: path.join,
    starterHome: config.starterHome,
  });
  // dist-electron sits two levels below the repository root in development.
  const rootDir = path.resolve(input.dirname, "../../..");
  const appRoot = input.isPackaged ? input.appPath : rootDir;

  return DesktopEnvironment.of({
    path,
    dirname: input.dirname,
    platform: input.platform,
    isPackaged: input.isPackaged,
    isDevelopment,
    appVersion: input.appVersion,
    electronVersion: input.electronVersion,
    appPath: input.appPath,
    resourcesPath: input.resourcesPath,
    homeDirectory,
    appDataDirectory,
    baseDir,
    stateDir,
    desktopSettingsPath: path.join(stateDir, "desktop-settings.json"),
    logDir: path.join(stateDir, "logs"),
    rootDir,
    appRoot,
    backendEntryPath: input.isPackaged
      ? path.join(appRoot, "apps/server/dist/bin.mjs")
      : path.join(rootDir, "apps/server/src/bin.ts"),
    backendCwd: input.isPackaged ? homeDirectory : appRoot,
    clientAssetsDir: path.join(appRoot, "apps/server/dist/client"),
    preloadPath: path.join(input.dirname, "preload.cjs"),
    compileCachePath: path.join(input.dirname, "compileCache.cjs"),
    appUpdateYmlPath: input.isPackaged
      ? path.join(input.resourcesPath, "app-update.yml")
      : path.join(input.appPath, "dev-app-update.yml"),
    devServerUrl: config.devServerUrl,
    configuredBackendPort: config.configuredBackendPort,
    appImagePath: config.appImagePath,
    otlpTracesUrl: config.otlpTracesUrl,
    otlpExportIntervalMs: config.otlpExportIntervalMs,
    otlpHeaders: config.otlpHeaders,
    otlpProtocol: config.otlpProtocol,
    displayName: resolveDisplayName(isDevelopment),
    appUserModelId: Option.getOrElse(config.appUserModelIdOverride, () =>
      isDevelopment ? `${APP_USER_MODEL_ID}.dev` : APP_USER_MODEL_ID,
    ),
    linuxDesktopEntryName: resolveLinuxDesktopEntryName(isDevelopment),
    resolveResourcePathCandidates: (fileName) => [
      path.join(input.dirname, "../resources", fileName),
      path.join(input.resourcesPath, "resources", fileName),
      path.join(input.resourcesPath, fileName),
    ],
  });
});

export const layer = (input: MakeDesktopEnvironmentInput) =>
  Layer.effect(DesktopEnvironment, make(input));
