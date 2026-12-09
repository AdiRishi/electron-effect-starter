import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeUtil from "node:util";

import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redactable from "effect/Redactable";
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

const layerConfig = (overrides?: Partial<ServerConfig.ServerConfigShape>) =>
  ServerConfig.layerTest(overrides).pipe(Layer.provideMerge(NodeServices.layer));

/** Logs one warning through the server logger and returns what its console printed. */
const printThroughConsole = (fields: object) =>
  Effect.gen(function* () {
    const printed: Array<string> = [];
    const testConsole = {
      ...globalThis.console,
      log: (...args: ReadonlyArray<unknown>) => {
        printed.push(NodeUtil.format(...args));
      },
    } satisfies Console.Console;
    yield* Effect.logWarning("pull request watch check failed", fields).pipe(
      Effect.provide(ServerLogger.layer),
      Effect.provideService(Console.Console, testConsole),
    );
    return printed.join("\n");
  }).pipe(Effect.provide(layerConfig({ logLevel: "Info" })));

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
    ).pipe(Effect.provide(ServerLogger.layer), Effect.provideService(Console.Console, console));
    const { serverLogPath } = yield* ServerConfig.ServerConfig;
    const fileLog = yield* FileSystem.FileSystem.use((fs) => fs.readFileString(serverLogPath));

    for (const output of [printed.join("\n"), fileLog]) {
      assert.include(output, "wsTicket=<redacted>");
      assert.include(output, "Upgrade failed for /ws?protocolVersion=1&wsTicket=<redacted>");
      assert.notInclude(output, "message-ticket");
      assert.notInclude(output, "cause-ticket");
    }
  }).pipe(Effect.provide(layerConfig())),
);

it.effect("prints a cause passed as a log field instead of collapsing it", () =>
  Effect.gen(function* () {
    const output = yield* printThroughConsole({
      threadId: "thread-1",
      cause: Cause.fail(new Error("gh: HTTP 502 from api.github.com")),
    });

    assert.include(output, "threadId: 'thread-1'");
    assert.include(output, "gh: HTTP 502 from api.github.com");
    assert.notInclude(output, "[Object]");
  }),
);

it.effect("leaves getters uncalled while printing a cause field", () =>
  Effect.gen(function* () {
    const output = yield* printThroughConsole({
      cause: Cause.fail(new Error("upstream refused")),
      get detail(): string {
        throw new Error("getter must not run");
      },
    });

    assert.include(output, "upstream refused");
    assert.notInclude(output, "getter must not run");
  }),
);

it.effect("leaves a message with its own redaction hook to that hook", () =>
  Effect.gen(function* () {
    const output = yield* printThroughConsole({
      token: "secret-token-value",
      cause: Cause.fail(new Error("upstream refused")),
      [Redactable.symbolRedactable](this: { readonly cause: unknown }) {
        return { token: "<redacted>", cause: Cause.isCause(this.cause) ? "cause" : "missing" };
      },
    });

    assert.include(output, "token: '<redacted>'");
    assert.include(output, "cause: 'cause'");
    assert.notInclude(output, "secret-token-value");
  }),
);

it.effect("redacts WebSocket tickets from a cause passed as a log field", () =>
  Effect.gen(function* () {
    const output = yield* printThroughConsole({
      cause: Cause.fail(new UpgradeFailed({ url: "/ws?protocolVersion=1&wsTicket=field-ticket" })),
    });

    assert.include(output, "Upgrade failed for /ws?protocolVersion=1&wsTicket=<redacted>");
    assert.notInclude(output, "field-ticket");
  }),
);
