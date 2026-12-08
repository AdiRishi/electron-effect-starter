import { DesktopThemePreference } from "@starter/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as ElectronTheme from "../../electron/ElectronTheme.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const getTheme = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_THEME_CHANNEL,
  payload: Schema.Void,
  result: DesktopThemePreference,
  handler: Effect.fn("desktop.ipc.theme.getTheme")(function* () {
    const settings = yield* DesktopAppSettings.DesktopAppSettings;
    return (yield* settings.get).themePreference;
  }),
});

export const setTheme = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_THEME_CHANNEL,
  payload: DesktopThemePreference,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.theme.setTheme")(function* (theme) {
    const settings = yield* DesktopAppSettings.DesktopAppSettings;
    const electronTheme = yield* ElectronTheme.ElectronTheme;
    yield* settings.setThemePreference(theme);
    yield* electronTheme.setSource(theme);
  }),
});
