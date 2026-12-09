import type { DesktopBridge, DesktopUpdateState } from "@starter/contracts";

import { stubGlobal } from "./render.tsx";

const unused = (method: string) => () =>
  Promise.reject(new Error(`This test does not use desktopBridge.${method}.`));

export const IDLE_UPDATE_STATE: DesktopUpdateState = {
  enabled: true,
  status: "idle",
  currentVersion: "1.0.0",
  availableVersion: null,
  downloadedVersion: null,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
};

/**
 * The main process side of the preload bridge: it holds the update state and pushes every
 * change to subscribers. Installs itself on `window.desktopBridge` until disposed.
 */
export class FakeDesktopBridge implements Disposable {
  private updateListeners = new Set<(state: DesktopUpdateState) => void>();
  private readonly restore: Disposable;
  updateState: DesktopUpdateState;
  readonly bridge: DesktopBridge;

  constructor(overrides: Partial<DesktopBridge> = {}, updateState = IDLE_UPDATE_STATE) {
    this.updateState = updateState;
    this.bridge = {
      getAppInfo: unused("getAppInfo"),
      getLocalServerUrl: unused("getLocalServerUrl"),
      getLocalAuthToken: unused("getLocalAuthToken"),
      openExternal: unused("openExternal"),
      getTheme: unused("getTheme"),
      setTheme: unused("setTheme"),
      getUpdateState: async () => this.updateState,
      checkForUpdates: unused("checkForUpdates"),
      downloadUpdate: unused("downloadUpdate"),
      installUpdate: unused("installUpdate"),
      onUpdateState: (listener) => {
        this.updateListeners.add(listener);
        return () => this.updateListeners.delete(listener);
      },
      onMenuAction: () => () => undefined,
      ...overrides,
    };
    this.restore = stubGlobal("desktopBridge", this.bridge);
  }

  pushUpdateState(changes: Partial<DesktopUpdateState>): DesktopUpdateState {
    this.updateState = { ...this.updateState, ...changes };
    for (const listener of this.updateListeners) listener(this.updateState);
    return this.updateState;
  }

  [Symbol.dispose]() {
    this.restore[Symbol.dispose]();
  }
}
