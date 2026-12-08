import * as Effect from "effect/Effect";
import * as HttpServer from "effect/http/HttpServer";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ServerConfig from "./config.ts";
import { resolveLocalOrigin } from "./serverRuntimeState.ts";

/** The bound origin, which differs from the configured port when the server listens on port 0. */
export const resolveListeningOrigin = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const { address } = yield* HttpServer.HttpServer;
  return resolveLocalOrigin(config.host, "port" in address ? address.port : config.port);
});

export const headlessServeOutput = Effect.gen(function* () {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const origin = yield* resolveListeningOrigin;
  const pairingUrl = yield* auth.issueStartupPairingUrl(origin);
  return [
    "Server is ready.",
    `Connection string: ${origin}`,
    `Pairing URL: ${pairingUrl}`,
    "",
  ].join("\n");
});
