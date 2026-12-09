import { assert, describe, it } from "vitest";

import { verifyPreloadBundle } from "./verify-preload-bundle.mjs";

const validPreload = `
  const electron = require("electron");
  const GET_APP_INFO_CHANNEL = "desktop:get-app-info";
  electron.contextBridge.exposeInMainWorld("desktopBridge", {
    getAppInfo: () => electron.ipcRenderer.invoke(GET_APP_INFO_CHANNEL),
    getLocalServerUrl: () => null,
    getLocalAuthToken: () => null,
    openExternal: () => Promise.resolve(true),
    getTheme: () => Promise.resolve("system"),
    setTheme: () => Promise.resolve(),
    getUpdateState: () => Promise.resolve(null),
    checkForUpdates: () => Promise.resolve(null),
    downloadUpdate: () => Promise.resolve(null),
    installUpdate: () => Promise.resolve(null),
    onUpdateState: () => () => undefined,
    onMenuAction: () => () => undefined,
  });
`;

describe("desktop preload bundle verifier", () => {
  it("rejects a required API whose exposed value is not callable", () => {
    assert.throws(
      () =>
        verifyPreloadBundle(
          validPreload.replace(
            "getAppInfo: () => electron.ipcRenderer.invoke(GET_APP_INFO_CHANNEL),",
            "getAppInfo: undefined,",
          ),
        ),
      /missing executable APIs: getAppInfo/,
    );
  });

  it("rejects dynamic imports with comments before the opening parenthesis", () => {
    assert.throws(
      () =>
        verifyPreloadBundle(`${validPreload}\nimport /* @vite-ignore */("unsupported-module");`),
      /dynamic import\(\)/,
    );
  });

  it("rejects unsupported require calls with comments before the opening parenthesis", () => {
    assert.throws(
      () => verifyPreloadBundle(`${validPreload}\nrequire /* @__PURE__ */ ("node:fs");`),
      /unsupported sandbox imports: node:fs/,
    );
  });
});
