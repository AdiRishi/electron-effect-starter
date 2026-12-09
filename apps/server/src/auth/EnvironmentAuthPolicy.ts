import type { ServerAuthDescriptor } from "@starter/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { resolveSessionCookieName } from "./utils.ts";

export class EnvironmentAuthPolicy extends Context.Service<
  EnvironmentAuthPolicy,
  { readonly descriptor: ServerAuthDescriptor }
>()("@starter/server/auth/EnvironmentAuthPolicy") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const { environmentId } = yield* ServerEnvironment.ServerEnvironment;
  return EnvironmentAuthPolicy.of({
    descriptor: {
      sessionCookieName: resolveSessionCookieName({
        mode: config.mode,
        port: config.port,
        host: config.host,
        stateDir: config.stateDir,
        environmentId,
        development: config.devUrl !== undefined,
      }),
    },
  });
});

export const layer = Layer.effect(EnvironmentAuthPolicy, make);
