import { DesktopLocalAuthBootstrapResult } from "@starter/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopBackendManager from "../../backend/DesktopBackendManager.ts";
import * as DesktopLocalEnvironmentAuth from "../../backend/DesktopLocalEnvironmentAuth.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const getLocalServerUrl = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_LOCAL_SERVER_URL_CHANNEL,
  payload: Schema.Void,
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.server.getLocalServerUrl")(function* () {
    const backend = yield* DesktopBackendManager.DesktopBackendManager;
    // The renderer asks during its first render, which can precede readiness. The startup
    // recovery window reports a backend that keeps failing, so this waits through restarts.
    const config = yield* backend.waitForReady(Duration.infinity);
    return config.httpBaseUrl.href;
  }),
});

export const getLocalAuthToken = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_LOCAL_AUTH_TOKEN_CHANNEL,
  payload: Schema.UndefinedOr(
    Schema.Struct({
      forceRefresh: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  result: DesktopLocalAuthBootstrapResult,
  handler: Effect.fn("desktop.ipc.server.getLocalAuthToken")(function* (input) {
    const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
    return yield* auth.getBearerSession(input);
  }),
});
