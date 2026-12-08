import type { DesktopBridge, DesktopMenuAction, DesktopUpdateState } from "@starter/contracts";
import { contextBridge, ipcRenderer } from "electron";

import * as IpcChannels from "./ipc/channels.ts";

const MENU_ACTIONS: ReadonlySet<string> = new Set<DesktopMenuAction>(["new-note", "open-settings"]);

const isMenuAction = (value: unknown): value is DesktopMenuAction =>
  typeof value === "string" && MENU_ACTIONS.has(value);

const subscribe = <A>(
  channel: string,
  accept: (value: unknown) => value is A,
  listener: (value: A) => void,
) => {
  const wrappedListener = (_event: Electron.IpcRendererEvent, value: unknown) => {
    if (accept(value)) listener(value);
  };
  ipcRenderer.on(channel, wrappedListener);
  return () => {
    ipcRenderer.removeListener(channel, wrappedListener);
  };
};

// Only the trusted main process sends on this channel, so a shape check is enough here.
const isUpdateState = (value: unknown): value is DesktopUpdateState =>
  typeof value === "object" && value !== null && "status" in value;

contextBridge.exposeInMainWorld("desktopBridge", {
  getAppInfo: () => ipcRenderer.invoke(IpcChannels.GET_APP_INFO_CHANNEL),
  getLocalServerUrl: () => ipcRenderer.invoke(IpcChannels.GET_LOCAL_SERVER_URL_CHANNEL),
  getLocalAuthToken: () => ipcRenderer.invoke(IpcChannels.GET_LOCAL_AUTH_TOKEN_CHANNEL),
  openExternal: (url) => ipcRenderer.invoke(IpcChannels.OPEN_EXTERNAL_CHANNEL, url),
  getTheme: () => ipcRenderer.invoke(IpcChannels.GET_THEME_CHANNEL),
  setTheme: (theme) => ipcRenderer.invoke(IpcChannels.SET_THEME_CHANNEL, theme),
  getUpdateState: () => ipcRenderer.invoke(IpcChannels.UPDATE_GET_STATE_CHANNEL),
  checkForUpdates: () => ipcRenderer.invoke(IpcChannels.UPDATE_CHECK_CHANNEL),
  downloadUpdate: () => ipcRenderer.invoke(IpcChannels.UPDATE_DOWNLOAD_CHANNEL),
  installUpdate: () => ipcRenderer.invoke(IpcChannels.UPDATE_INSTALL_CHANNEL),
  onUpdateState: (listener) => subscribe(IpcChannels.UPDATE_STATE_CHANNEL, isUpdateState, listener),
  onMenuAction: (listener) => subscribe(IpcChannels.MENU_ACTION_CHANNEL, isMenuAction, listener),
} satisfies DesktopBridge);
