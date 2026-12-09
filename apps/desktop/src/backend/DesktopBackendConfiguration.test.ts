import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@starter/shared/HostProcess";
import * as NetService from "@starter/shared/Net";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopBackendConfiguration from "./DesktopBackendConfiguration.ts";

const inheritedEnv = {
  STARTER_PORT: "9999",
  STARTER_MODE: "web",
  STARTER_HOST: "0.0.0.0",
  STARTER_NO_BROWSER: "false",
  STARTER_LOG_LEVEL: "Debug",
  STARTER_LOG_WS_EVENTS: "true",
};

const layerConfiguration = DesktopBackendConfiguration.layer.pipe(
  Layer.provide(
    DesktopEnvironment.layer({
      dirname: "/repo/apps/desktop/dist-electron",
      homeDirectory: "/home/user",
      platform: "linux",
      appVersion: "1.2.3",
      appPath: "/repo",
      isPackaged: true,
      resourcesPath: "/opt/starter/resources",
      electronVersion: "45.0.0",
    }),
  ),
  Layer.provide(DesktopConfig.layerTest(inheritedEnv)),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)),
);

describe("DesktopBackendConfiguration", () => {
  it.effect("blanks the variables the desktop sets and lets logging settings through", () =>
    Effect.gen(function* () {
      const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
      const config = yield* configuration.resolve;

      // The child extends the desktop's environment: an undefined entry removes a variable.
      for (const name of ["STARTER_PORT", "STARTER_MODE", "STARTER_HOST", "STARTER_NO_BROWSER"]) {
        assert.isTrue(Object.hasOwn(config.env, name), name);
        assert.isUndefined(config.env[name], name);
      }
      assert.isFalse(Object.hasOwn(config.env, "STARTER_LOG_LEVEL"));
      assert.isFalse(Object.hasOwn(config.env, "STARTER_LOG_WS_EVENTS"));
      assert.strictEqual(config.env.ELECTRON_RUN_AS_NODE, "1");
      assert.strictEqual(config.bootstrap.port, 9999);
    }).pipe(
      Effect.provide(layerConfiguration),
      Effect.provideService(HostProcess.Environment, inheritedEnv),
    ),
  );
});
