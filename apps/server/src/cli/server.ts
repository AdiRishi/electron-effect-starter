import * as Effect from "effect/Effect";
import { Command, GlobalFlag } from "effect/cli";

import * as ServerConfig from "../config.ts";
import { stopOnLauncherLoss } from "../launcherWatch.ts";
import { type CliServerFlags, resolveServerConfig, serverCommandFlags } from "./config.ts";

// Untraced: a span that lasts the whole process would parent everything the server does.
export const runServerCommand = Effect.fnUntraced(function* (
  flags: CliServerFlags,
  startupPresentation: ServerConfig.StartupPresentation,
) {
  // Loaded lazily so `pair` and `--help` skip the server's module graph.
  const { runServer } = yield* Effect.promise(() => import("../server.ts"));
  const config = yield* resolveServerConfig(flags, yield* GlobalFlag.LogLevel, {
    startupPresentation,
  });
  const run = runServer.pipe(Effect.provideService(ServerConfig.ServerConfig, config));
  if (config.mode !== "desktop" || config.desktopBootstrapSecret === undefined) return yield* run;
  return yield* stopOnLauncherLoss(run);
});

export const serveCommand = Command.make("serve", serverCommandFlags).pipe(
  Command.withDescription(
    "Run the server without opening a browser, and print its address and a pairing URL.",
  ),
  Command.withHandler((flags) => runServerCommand(flags, "headless")),
);
