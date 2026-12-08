import * as Effect from "effect/Effect";

import * as DesktopIpc from "./DesktopIpc.ts";
import { getAppInfo } from "./methods/app.ts";
import { getLocalAuthToken, getLocalServerUrl } from "./methods/server.ts";
import { openExternal } from "./methods/shell.ts";
import { getTheme, setTheme } from "./methods/theme.ts";
import {
  checkForUpdates,
  downloadUpdate,
  getUpdateState,
  installUpdate,
} from "./methods/updates.ts";

export const installDesktopIpcHandlers = Effect.fn("desktop.ipc.installHandlers")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  yield* ipc.handle(getAppInfo);
  yield* ipc.handle(getLocalServerUrl);
  yield* ipc.handle(getLocalAuthToken);
  yield* ipc.handle(openExternal);
  yield* ipc.handle(getTheme);
  yield* ipc.handle(setTheme);
  yield* ipc.handle(getUpdateState);
  yield* ipc.handle(checkForUpdates);
  yield* ipc.handle(downloadUpdate);
  yield* ipc.handle(installUpdate);
});
