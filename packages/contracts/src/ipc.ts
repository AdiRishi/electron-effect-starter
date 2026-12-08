import * as Schema from "effect/Schema";

import { IsoDateTime, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const DesktopUpdateStatus = Schema.Literals([
  "disabled",
  "idle",
  "checking",
  "up-to-date",
  "available",
  "downloading",
  "downloaded",
  "error",
]);
export type DesktopUpdateStatus = typeof DesktopUpdateStatus.Type;

export const DesktopUpdateChannel = Schema.Literals(["latest", "prerelease"]);
export type DesktopUpdateChannel = typeof DesktopUpdateChannel.Type;

export const DesktopThemePreference = Schema.Literals(["system", "light", "dark"]);
export type DesktopThemePreference = typeof DesktopThemePreference.Type;

export const DesktopUpdateState = Schema.Struct({
  enabled: Schema.Boolean,
  status: DesktopUpdateStatus,
  channel: DesktopUpdateChannel,
  currentVersion: TrimmedNonEmptyString,
  availableVersion: Schema.NullOr(Schema.String),
  downloadedVersion: Schema.NullOr(Schema.String),
  downloadPercent: Schema.NullOr(Schema.Number),
  checkedAt: Schema.NullOr(IsoDateTime),
  message: Schema.NullOr(Schema.String),
  errorContext: Schema.NullOr(Schema.Literals(["check", "download", "install"])),
  canRetry: Schema.Boolean,
});
export type DesktopUpdateState = typeof DesktopUpdateState.Type;

/** A bearer session the main process obtained by redeeming its desktop bootstrap token. */
export const DesktopLocalAuthBootstrapResult = Schema.Struct({
  sessionToken: TrimmedNonEmptyString,
  expiresAt: IsoDateTime,
});
export type DesktopLocalAuthBootstrapResult = typeof DesktopLocalAuthBootstrapResult.Type;

export const DesktopWindowBounds = Schema.Struct({
  x: Schema.Int,
  y: Schema.Int,
  width: PositiveInt,
  height: PositiveInt,
  maximized: Schema.Boolean,
});
export type DesktopWindowBounds = typeof DesktopWindowBounds.Type;

export const DesktopAppInfo = Schema.Struct({
  name: TrimmedNonEmptyString,
  version: TrimmedNonEmptyString,
  platform: Schema.Literals(["darwin", "linux", "win32"]),
  isPackaged: Schema.Boolean,
});
export type DesktopAppInfo = typeof DesktopAppInfo.Type;

export const DesktopMenuAction = Schema.Literals(["new-note", "open-settings"]);
export type DesktopMenuAction = typeof DesktopMenuAction.Type;

/** Installed on `window.desktopBridge` by the preload script; absent in a plain browser. */
export interface DesktopBridge {
  readonly getAppInfo: () => Promise<DesktopAppInfo>;
  readonly getLocalServerUrl: () => Promise<string>;
  readonly getLocalAuthToken: () => Promise<DesktopLocalAuthBootstrapResult>;
  readonly openExternal: (url: string) => Promise<boolean>;
  readonly getTheme: () => Promise<DesktopThemePreference>;
  readonly setTheme: (theme: DesktopThemePreference) => Promise<void>;
  readonly getUpdateState: () => Promise<DesktopUpdateState>;
  readonly checkForUpdates: () => Promise<DesktopUpdateState>;
  readonly downloadUpdate: () => Promise<DesktopUpdateState>;
  readonly installUpdate: () => Promise<DesktopUpdateState>;
  readonly onUpdateState: (listener: (state: DesktopUpdateState) => void) => () => void;
  readonly onMenuAction: (listener: (action: DesktopMenuAction) => void) => () => void;
}
