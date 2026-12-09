import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerConfig from "./config.ts";
import * as ServerLogger from "./serverLogger.ts";

class UpgradeFailed extends Schema.TaggedError<UpgradeFailed, { readonly brand: unique symbol }>()(
  "UpgradeFailed",
  { url: Schema.String },
) {
  override get message(): string {
    return `Upgrade failed for ${this.url}`;
  }
}

const layer = ServerLogger.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest()),
  Layer.provideMerge(NodeServices.layer),
);

it.effect("WebSocket tickets are redacted from log messages and causes", () =>
  Effect.gen(function* () {
    const printed: Array<string> = [];
    const capture = (...args: ReadonlyArray<unknown>) => {
      printed.push(args.map(String).join(" "));
    };
    const console: Console.Console = Object.assign(Object.create(globalThis.console), {
      log: capture,
      error: capture,
    });

    yield* Effect.logError(
      "GET /ws?wsTicket=message-ticket failed",
      Cause.fail(new UpgradeFailed({ url: "/ws?protocolVersion=1&wsTicket=cause-ticket" })),
    ).pipe(Effect.provideService(Console.Console, console));
    const { serverLogPath } = yield* ServerConfig.ServerConfig;
    const fileLog = yield* FileSystem.FileSystem.use((fs) => fs.readFileString(serverLogPath));

    for (const output of [printed.join("\n"), fileLog]) {
      assert.include(output, "wsTicket=[redacted]");
      assert.include(output, "Upgrade failed for /ws?protocolVersion=1&wsTicket=[redacted]");
      assert.notInclude(output, "message-ticket");
      assert.notInclude(output, "cause-ticket");
    }
  }).pipe(Effect.provide(layer)),
);
