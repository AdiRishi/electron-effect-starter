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
} from "./DesktopLinuxStartup.ts";

function readSwitch(switchName: string): string | null {
  if (!Electron.app.commandLine.hasSwitch(switchName)) return null;
  const value = Electron.app.commandLine.getSwitchValue(switchName).trim();
  return value.length > 0 ? value : null;
}

const configureLinux = (input: {
  readonly env: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
  readonly executablePath: string;
}) => {
  const isDevelopment = (input.env.VITE_DEV_SERVER_URL ?? "").trim().length > 0;
  const desktopEntryName = resolveLinuxDesktopEntryName(isDevelopment);
  // The XDG portal identifies the app through a desktop entry that must name a live executable.
  try {
    const dataHome =
      input.env.XDG_DATA_HOME?.trim() ||
      NodePath.posix.join(input.homeDirectory, ".local", "share");
    const applicationsDir = NodePath.posix.join(dataHome, "applications");
    NodeFS.mkdirSync(applicationsDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.posix.join(applicationsDir, desktopEntryName),
      renderDesktopEntry({
        displayName: resolveDisplayName(isDevelopment),
        execTarget: input.env.APPIMAGE?.trim() || input.executablePath,
        scheme: ElectronProtocol.getDesktopScheme(isDevelopment),
      }),
      "utf8",
    );
  } catch {}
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
  const executablePath = yield* HostProcess.ExecutablePath;
  yield* Effect.sync(() => configureLinux({ env, homeDirectory, executablePath }));
}).pipe(Effect.withSpan("desktop.electron.configureBeforeReady"));

// Scheme privileges and switches must be in place before later layers can observe readiness.
export const layer = Layer.mergeAll(
  ElectronProtocol.layerSchemePrivileges,
  Layer.effectDiscard(make),
);
