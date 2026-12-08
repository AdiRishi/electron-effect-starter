import type { DesktopMenuAction, DesktopUpdateChannel } from "@starter/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import type * as Electron from "electron";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import * as DesktopWindow from "./DesktopWindow.ts";

export class DesktopApplicationMenuActionError extends Schema.TaggedError<DesktopApplicationMenuActionError>()(
  "DesktopApplicationMenuActionError",
  {
    action: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop menu action "${this.action}" failed.`;
  }
}

export class DesktopApplicationMenu extends Context.Service<
  DesktopApplicationMenu,
  {
    readonly configure: Effect.Effect<void>;
  }
>()("@starter/desktop/window/DesktopApplicationMenu") {}

type DesktopApplicationMenuRuntimeServices =
  | DesktopUpdates.DesktopUpdates
  | DesktopWindow.DesktopWindow
  | ElectronDialog.ElectronDialog;

const { logError: logMenuError } = makeComponentLogger("desktop-menu");

const dispatchMenuAction = Effect.fn("desktop.menu.dispatchMenuAction")(function* (
  action: DesktopMenuAction,
) {
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  yield* desktopWindow.dispatchMenuAction(action);
});

const checkForUpdatesFromMenu = Effect.fn("desktop.menu.checkForUpdates")(function* (
  appName: string,
) {
  const updates = yield* DesktopUpdates.DesktopUpdates;
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  const current = yield* updates.getState;

  if (!current.enabled) {
    yield* electronDialog.showMessageBox({
      type: "info",
      title: "Updates unavailable",
      message: "Automatic updates are not available right now.",
      ...(current.message === null ? {} : { detail: current.message }),
      buttons: ["OK"],
    });
    return;
  }

  // Opening a window before backend confirmation can strand it on failed auth bootstrap.
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  yield* desktopWindow.activate;
  const state = yield* updates.check("menu");

  switch (state.status) {
    case "up-to-date": {
      yield* electronDialog.showMessageBox({
        type: "info",
        title: "You're up to date",
        message: `${appName} ${state.currentVersion} is the newest version available.`,
        buttons: ["OK"],
      });
      return;
    }
    case "available": {
      const { response } = yield* electronDialog.showMessageBox({
        type: "info",
        title: "Update available",
        message:
          state.availableVersion === null
            ? `A new version of ${appName} is available.`
            : `${appName} ${state.availableVersion} is available.`,
        detail: `You're running ${appName} ${state.currentVersion}.`,
        buttons: ["Download", "Later"],
        defaultId: 0,
        cancelId: 1,
      });
      if (response === 0) yield* updates.download;
      return;
    }
    case "downloading": {
      yield* electronDialog.showMessageBox({
        type: "info",
        title: "Update downloading",
        message: `A new version of ${appName} is already downloading.`,
        buttons: ["OK"],
      });
      return;
    }
    case "downloaded": {
      const version = state.downloadedVersion ?? state.availableVersion;
      const { response } = yield* electronDialog.showMessageBox({
        type: "info",
        title: "Update ready",
        message:
          version === null
            ? `A new version of ${appName} is ready to install.`
            : `${appName} ${version} is ready to install.`,
        detail: `${appName} will restart to install it.`,
        buttons: ["Restart", "Later"],
        defaultId: 0,
        cancelId: 1,
      });
      if (response === 0) yield* updates.install;
      return;
    }
    case "error": {
      yield* electronDialog.showMessageBox({
        type: "warning",
        title: "Update check failed",
        message: "Could not check for updates.",
        detail: state.message ?? "An unknown error occurred. Try again later.",
        buttons: ["OK"],
      });
      return;
    }
    default:
      return;
  }
});

const make = Effect.gen(function* () {
  const electronMenu = yield* ElectronMenu.ElectronMenu;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const updates = yield* DesktopUpdates.DesktopUpdates;
  const context = yield* Effect.context<DesktopApplicationMenuRuntimeServices>();
  const runPromise = Effect.runPromiseWith(context);
  const appName = environment.displayName;
  const isMac = environment.platform === "darwin";

  const runMenuEffect = <E>(
    action: string,
    effect: Effect.Effect<void, E, DesktopApplicationMenuRuntimeServices>,
  ) => {
    void runPromise(
      effect.pipe(
        Effect.annotateLogs({ action }),
        Effect.withSpan("desktop.menu.action"),
        Effect.catchCause((cause) => {
          const error = new DesktopApplicationMenuActionError({ action, cause });
          return logMenuError(error.message, { error });
        }),
      ),
    );
  };

  const configure: Effect.Effect<void> = Effect.gen(function* () {
    const { channel } = yield* updates.getState;

    const checkForUpdatesClick = () => {
      runMenuEffect("check-for-updates", checkForUpdatesFromMenu(appName));
    };
    const settingsClick = () => {
      runMenuEffect("open-settings", dispatchMenuAction("open-settings"));
    };
    const newNoteClick = () => {
      runMenuEffect("new-note", dispatchMenuAction("new-note"));
    };
    // The menu rebuilds after every attempt so the radio reflects the channel actually in effect.
    const channelItem = (
      value: DesktopUpdateChannel,
      label: string,
    ): Electron.MenuItemConstructorOptions => ({
      label,
      type: "radio",
      checked: channel === value,
      click: () => {
        runMenuEffect(
          `set-update-channel-${value}`,
          updates.setChannel(value).pipe(Effect.ensuring(configure)),
        );
      },
    });
    const updateItems: Electron.MenuItemConstructorOptions[] = [
      { label: "Check for Updates...", click: checkForUpdatesClick },
      {
        label: "Update Channel",
        submenu: [channelItem("latest", "Latest"), channelItem("prerelease", "Prerelease")],
      },
    ];
    const settingsItem: Electron.MenuItemConstructorOptions = {
      label: "Settings...",
      accelerator: "CmdOrCtrl+,",
      click: settingsClick,
    };

    const template: Electron.MenuItemConstructorOptions[] = [];

    if (isMac) {
      template.push({
        label: appName,
        submenu: [
          { role: "about", label: `About ${appName}` },
          ...updateItems,
          { type: "separator" },
          settingsItem,
          { type: "separator" },
          { role: "services" },
          { type: "separator" },
          { role: "hide", label: `Hide ${appName}` },
          { role: "hideOthers" },
          { role: "unhide" },
          { type: "separator" },
          { role: "quit", label: `Quit ${appName}` },
        ],
      });
    }

    template.push(
      {
        label: "File",
        submenu: [
          { label: "New Note", accelerator: "CmdOrCtrl+N", click: newNoteClick },
          { type: "separator" },
          ...(isMac
            ? [{ role: "close" as const }]
            : [settingsItem, { type: "separator" as const }, { role: "quit" as const }]),
        ],
      },
      { role: "editMenu" },
      {
        label: "View",
        submenu: [
          { role: "reload" },
          { role: "forceReload" },
          { role: "toggleDevTools" },
          { type: "separator" },
          { role: "resetZoom" },
          { role: "zoomIn" },
          { role: "zoomOut" },
          { type: "separator" },
          { role: "togglefullscreen" },
        ],
      },
      { role: "windowMenu" },
    );
    if (!isMac) template.push({ role: "help", submenu: updateItems });

    yield* electronMenu.setApplicationMenu(template);
  }).pipe(Effect.withSpan("desktop.menu.configure"));

  return DesktopApplicationMenu.of({ configure });
});

export const layer = Layer.effect(DesktopApplicationMenu, make);
