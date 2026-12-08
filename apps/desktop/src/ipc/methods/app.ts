import { DesktopAppInfo } from "@starter/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

// Electron reports any Node platform; the bridge contract admits only the three it ships on.
const decodeAppInfo = Schema.decodeUnknownEffect(DesktopAppInfo);

export const getAppInfo = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_APP_INFO_CHANNEL,
  payload: Schema.Void,
  result: DesktopAppInfo,
  handler: Effect.fn("desktop.ipc.app.getAppInfo")(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    return yield* decodeAppInfo({
      name: environment.displayName,
      version: environment.appVersion,
      platform: environment.platform,
      isPackaged: environment.isPackaged,
    });
  }),
});
