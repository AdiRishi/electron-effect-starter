// @effect-diagnostics nodeBuiltinImport:off - pre-ready setup writes the Linux desktop entry and asks Hyprland for its version synchronously, before Electron emits ready.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@starter/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Electron from "electron";

import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import { resolveDisplayName, resolveLinuxDesktopEntryName } from "./DesktopEnvironment.ts";
import {
  renderDesktopEntry,
  resolveLinuxDisableFeaturesSwitch,
  resolveLinuxPasswordStoreSwitch,
  restoreEarlyLinuxDeviceScaleFactor,
} from "./DesktopLinuxStartup.ts";

function readSwitch(switchName: string): string | null {
  if (!Electron.app.commandLine.hasSwitch(switchName)) return null;
  const value = Electron.app.commandLine.getSwitchValue(switchName).trim();
  return value.length > 0 ? value : null;
}

const systemDataDirectories = (env: NodeJS.ProcessEnv): ReadonlyArray<string> =>
  (env.XDG_DATA_DIRS?.trim() || "/usr/local/share:/usr/share")
    .split(":")
    .filter((directory) => directory.length > 0);

// The XDG portal identifies the app through a desktop entry that must name a live executable.
// Installed packages ship that entry; an AppImage has none, so it writes a hidden one.
const installAppImageDesktopEntry = (input: {
  readonly env: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
  readonly desktopEntryName: string;
}) => {
  const appImagePath = input.env.APPIMAGE?.trim();
  if (!Electron.app.isPackaged || !appImagePath || !NodeFS.existsSync(appImagePath)) return;
  // A user-level entry with an installed package's id would hide that package from launchers.
  const installedElsewhere = systemDataDirectories(input.env).some((directory) =>
    NodeFS.existsSync(NodePath.posix.join(directory, "applications", input.desktopEntryName)),
  );
  if (installedElsewhere) return;
  try {
    const dataHome =
      input.env.XDG_DATA_HOME?.trim() ||
      NodePath.posix.join(input.homeDirectory, ".local", "share");
    // The AppImage mounts at a new path on every launch, so the icon is copied out of it.
    const bundledIconPath = NodePath.join(
      NodePath.dirname(Electron.app.getAppPath()),
      "resources",
      "icon.png",
    );
    const iconsDir = NodePath.posix.join(dataHome, "icons");
    const iconPath = NodePath.posix.join(
      iconsDir,
      `${NodePath.posix.basename(input.desktopEntryName, ".desktop")}.png`,
    );
    const applicationsDir = NodePath.posix.join(dataHome, "applications");
    NodeFS.mkdirSync(iconsDir, { recursive: true });
    NodeFS.copyFileSync(bundledIconPath, iconPath);
    NodeFS.mkdirSync(applicationsDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.posix.join(applicationsDir, input.desktopEntryName),
      renderDesktopEntry({
        displayName: resolveDisplayName(false),
        execTarget: appImagePath,
        iconPath,
      }),
      "utf8",
    );
  } catch {}
};

const configureLinux = (input: {
  readonly env: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
}) => {
  restoreEarlyLinuxDeviceScaleFactor({
    env: input.env,
    homeDirectory: input.homeDirectory,
    joinPath: NodePath.posix.join,
    commandLine: Electron.app.commandLine,
    readFileString: (path) => NodeFS.readFileSync(path, "utf8"),
    writeFileString: (path, value) => {
      NodeFS.mkdirSync(NodePath.posix.dirname(path), { recursive: true });
      NodeFS.writeFileSync(path, value, "utf8");
    },
  });
  const isDevelopment = (input.env.VITE_DEV_SERVER_URL ?? "").trim().length > 0;
  const desktopEntryName = resolveLinuxDesktopEntryName(isDevelopment);
  if (!isDevelopment) {
    installAppImageDesktopEntry({ ...input, desktopEntryName });
  }
  // Chromium caches the portal identity; it must be set before any asynchronous initialization.
  Electron.app.setDesktopName(desktopEntryName);

  const passwordStore = resolveLinuxPasswordStoreSwitch(input.env);
  if (passwordStore !== null && readSwitch("password-store") === null) {
    Electron.app.commandLine.appendSwitch("password-store", passwordStore);
  }

  const disableFeatures = resolveLinuxDisableFeaturesSwitch({
    env: input.env,
    ozonePlatform: readSwitch("ozone-platform"),
    enableFeatures: readSwitch("enable-features"),
    disableFeatures: readSwitch("disable-features"),
    readHyprctlVersionJson: () =>
      NodeChildProcess.execFileSync("hyprctl", ["version", "-j"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 1000,
        maxBuffer: 64 * 1024,
      }),
  });
  if (disableFeatures !== null) {
    Electron.app.commandLine.appendSwitch("disable-features", disableFeatures);
  }
};

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform !== "linux") return;
  const env = yield* HostProcess.Environment;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  yield* Effect.sync(() => configureLinux({ env, homeDirectory }));
}).pipe(Effect.withSpan("desktop.electron.configureBeforeReady"));

// Scheme privileges and switches must be in place before later layers can observe readiness.
export const layer = Layer.mergeAll(
  ElectronProtocol.layerSchemePrivileges,
  Layer.effectDiscard(make),
);
