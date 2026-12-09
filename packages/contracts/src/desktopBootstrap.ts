import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  isNonBlank,
  PortSchema,
  PositiveInt,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

// A supervisor must not restart a server refused by the state-directory owner.
export const SERVER_EXIT_CODE_STATE_DIR_OWNED = 78;

// Not trimmed: the server must use the exact bytes the desktop app generated.
const BootstrapCredential = Schema.String.check(isNonBlank);

/** What the desktop app hands the server it spawns. */
export const DesktopBackendBootstrap = Schema.Struct({
  port: PortSchema,
  host: Schema.String,
  desktopBootstrapToken: BootstrapCredential,
  // Derives rotating bootstrap tokens instead of trusting desktopBootstrapToken indefinitely.
  desktopBootstrapSecret: BootstrapCredential,
  // Fresh per launch. A backend without a control channel proves it holds this before it counts as ready.
  desktopReadinessSecret: BootstrapCredential,
  controlFd: Schema.optionalKey(PositiveInt),
  stateDir: TrimmedNonEmptyString,
  // Dev is single-origin: browsers must pair through this URL.
  devUrl: Schema.optionalKey(Schema.String),
});
export type DesktopBackendBootstrap = typeof DesktopBackendBootstrap.Type;

/** File names under `<stateDir>/runtime`. */
export const DESKTOP_UPDATE_INSTALL_RECORD_FILE = "desktop-update-install.json";
export const SERVER_RUNTIME_STATE_FILE = "server-runtime.json";

export const DesktopUpdateInstallRecord = Schema.Struct({
  fromVersion: TrimmedNonEmptyString,
  targetVersion: TrimmedNonEmptyString,
});
export type DesktopUpdateInstallRecord = typeof DesktopUpdateInstallRecord.Type;

export const DesktopServerRuntimeState = Schema.Struct({
  version: Schema.Literal(1),
  pid: PositiveInt,
  host: Schema.String,
  port: PortSchema,
  origin: TrimmedNonEmptyString,
  devUrl: Schema.optionalKey(Schema.String),
  startedAt: IsoDateTime,
  serverVersion: TrimmedNonEmptyString,
});
export type DesktopServerRuntimeState = typeof DesktopServerRuntimeState.Type;
