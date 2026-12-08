import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@starter/shared/Net";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Command } from "effect/cli";

import packageJson from "../package.json" with { type: "json" };
import { serverCommandFlags } from "./cli/config.ts";
import { pairCommand } from "./cli/pair.ts";
import { runServerCommand, serveCommand } from "./cli/server.ts";

const layerCliRuntime = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer);

export const cli = Command.make("starter", serverCommandFlags).pipe(
  Command.withDescription("Run the server in this terminal and open it in your browser."),
  Command.withHandler((flags) => runServerCommand(flags, "browser")),
  Command.withSubcommands([serveCommand, pairCommand]),
);

export function runCli() {
  Command.run(cli, { version: packageJson.version }).pipe(
    Effect.provide(layerCliRuntime),
    NodeRuntime.runMain,
  );
}
