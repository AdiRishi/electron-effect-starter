import { DesktopLocalAuthBootstrapResult } from "@starter/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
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
    // The renderer asks during its first render, which can precede readiness.
    if (!(yield* backend.waitForReady(Duration.infinity))) {
      return yield* new DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuthBackendNotReadyError();
    }
    const config = yield* backend.currentConfig;
    if (Option.isNone(config)) {
      return yield* new DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuthBackendNotReadyError();
    }
    return config.value.httpBaseUrl.href;
  }),
});

export const getLocalAuthToken = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_LOCAL_AUTH_TOKEN_CHANNEL,
  payload: Schema.Void,
  result: DesktopLocalAuthBootstrapResult,
  handler: Effect.fn("desktop.ipc.server.getLocalAuthToken")(function* () {
    const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
    return yield* auth.getBearerSession;
  }),
});
