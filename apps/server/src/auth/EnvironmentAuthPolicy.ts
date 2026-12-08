import type { ServerAuthDescriptor, ServerAuthPolicy } from "@starter/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { isRemoteReachableHost, resolveSessionCookieName } from "./utils.ts";

export class EnvironmentAuthPolicy extends Context.Service<
  EnvironmentAuthPolicy,
  { readonly descriptor: ServerAuthDescriptor }
>()("@starter/server/auth/EnvironmentAuthPolicy") {}

export function resolveServerAuthPolicy(
  config: Pick<ServerConfig.ServerConfigShape, "mode" | "host">,
): ServerAuthPolicy {
  if (isRemoteReachableHost(config.host)) return "remote-reachable";
  return config.mode === "desktop" ? "desktop-managed-local" : "loopback-browser";
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const { environmentId } = yield* ServerEnvironment.ServerEnvironment;
  const policy = resolveServerAuthPolicy(config);
  return EnvironmentAuthPolicy.of({
    descriptor: {
      policy,
      bootstrapMethods:
        config.mode !== "desktop"
          ? ["one-time-token"]
          : policy === "remote-reachable"
            ? ["desktop-bootstrap", "one-time-token"]
            : ["desktop-bootstrap"],
      sessionMethods: ["browser-session-cookie", "bearer-session-token"],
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
