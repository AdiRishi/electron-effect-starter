import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EnvironmentAuthPolicy from "./EnvironmentAuthPolicy.ts";

const layer = (overrides: Partial<ServerConfig.ServerConfigShape>) =>
  EnvironmentAuthPolicy.layer.pipe(
    Layer.provide(ServerEnvironment.layer),
    Layer.provide(ServerConfig.layerTest(overrides)),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

it.effect("names a loopback web server's session cookie by its port and state", () =>
  Effect.gen(function* () {
    const { descriptor } = yield* EnvironmentAuthPolicy.EnvironmentAuthPolicy;

    assert.match(descriptor.sessionCookieName, /^starter_session_3773_[a-f0-9]{12}$/);
  }).pipe(Effect.provide(layer({ mode: "web", host: "127.0.0.1", port: 3773 }))),
);
