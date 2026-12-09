import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS,
  currentDesktopBootstrapToken,
} from "@starter/shared/desktopBootstrapToken";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as AuthPairingLinks from "../persistence/AuthPairingLinks.ts";
import * as DatabaseMigrationProgress from "../persistence/DatabaseMigrationProgress.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as PairingGrantStore from "./PairingGrantStore.ts";

const layer = (overrides?: Partial<ServerConfig.ServerConfigShape>) =>
  PairingGrantStore.layer.pipe(
    Layer.provide(AuthPairingLinks.layer),
    Layer.provide(Sqlite.layerMemory),
    Layer.provide(DatabaseMigrationProgress.layer),
    Layer.provide(ServerConfig.layerTest(overrides)),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const issue = (input?: { readonly purpose?: "startup" }) =>
  PairingGrantStore.PairingGrantStore.use((store) =>
    store.issueOneTimeToken({
      role: "client",
      scopes: ["app:read"],
      subject: "test",
      ...input,
    }),
  );

const consume = (credential: string) =>
  PairingGrantStore.PairingGrantStore.use((store) => store.consume(credential));

const rejection = (credential: string) =>
  Effect.flip(consume(credential)).pipe(
    Effect.map((error) =>
      error._tag === "BootstrapCredentialInvalidError" ? error.reason : error,
    ),
  );

it.effect("only one of two concurrent sign-ins can spend a pairing code", () =>
  Effect.gen(function* () {
    const { credential } = yield* issue();

    const results = yield* Effect.all([consume(credential), consume(credential)], {
      concurrency: "unbounded",
      mode: "result",
    });

    const outcomes = results.map((result) =>
      Result.isSuccess(result)
        ? "granted"
        : result.failure._tag === "BootstrapCredentialInvalidError"
          ? result.failure.reason
          : result.failure._tag,
    );
    assert.deepStrictEqual(outcomes.sort(), ["granted", "unavailable"]);
  }).pipe(Effect.provide(layer())),
);

it.effect("a rejected code says whether it was unknown, expired or already used", () =>
  Effect.gen(function* () {
    const used = yield* issue();
    yield* consume(used.credential);
    const expiring = yield* issue();
    yield* TestClock.adjust("5 minutes");

    assert.deepStrictEqual(
      [
        yield* rejection("ZZZZZZZZZZZZZZZZ"),
        yield* rejection(expiring.credential),
        yield* rejection(used.credential),
      ],
      ["unknown", "expired", "unavailable"],
    );
  }).pipe(Effect.provide(layer())),
);

it.effect("a code typed in lowercase groups with spaces and hyphens still signs in", () =>
  Effect.gen(function* () {
    const { credential } = yield* issue();
    const typed = credential.toLowerCase().match(/.{4}/g)?.join(" - ");

    const grant = yield* consume(` ${typed} `);

    assert.deepStrictEqual(grant.scopes, ["app:read"]);
  }).pipe(Effect.provide(layer())),
);

it.effect("a dev server's startup link lasts a day; other links last five minutes", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const startup = yield* issue({ purpose: "startup" });
    const ordinary = yield* issue();

    assert.deepStrictEqual(
      [startup, ordinary].map(({ expiresAt }) =>
        Duration.toMinutes(DateTime.distance(now, expiresAt)),
      ),
      [24 * 60, 5],
    );
  }).pipe(Effect.provide(layer({ devUrl: new URL("http://127.0.0.1:5173") }))),
);

it.effect("a packaged server's startup link lasts five minutes", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const startup = yield* issue({ purpose: "startup" });

    assert.strictEqual(Duration.toMinutes(DateTime.distance(now, startup.expiresAt)), 5);
  }).pipe(Effect.provide(layer())),
);

it.effect("accepts rotating desktop bootstrap tokens derived from the desktop secret", () =>
  Effect.gen(function* () {
    const window = DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS;

    yield* TestClock.adjust(Duration.days(5));
    const now = 5 * 24 * 60 * 60 * 1000;
    const current = yield* consume(
      yield* currentDesktopBootstrapToken("desktop-secret", now).pipe(
        Effect.provide(NodeCrypto.layerMac),
      ),
    );
    assert.strictEqual(current.method, "desktop-bootstrap");

    const staleToken = yield* currentDesktopBootstrapToken("desktop-secret", now - 2 * window).pipe(
      Effect.provide(NodeCrypto.layerMac),
    );
    assert.strictEqual(yield* rejection(staleToken), "unknown");
  }).pipe(Effect.provide(layer({ desktopBootstrapSecret: "desktop-secret" }))),
);
