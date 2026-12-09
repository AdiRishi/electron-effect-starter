import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerOwnership from "./serverOwnership.ts";
import * as ServerRuntimeState from "./serverRuntimeState.ts";

describe("server ownership", () => {
  const layerOwnership = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const makeState = ServerRuntimeState.makePersistedServerRuntimeState({
    config: { host: undefined, devUrl: undefined },
    port: 3773,
  });

  it.effect("lets only one of two racing starts own a state directory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "starter-owner-race-" });
      const paths = { stateDir: root, runtimeStatePath: path.join(root, "server-runtime.json") };
      const attempts = yield* Effect.all(
        [
          ServerOwnership.acquireServerOwnership(paths).pipe(Effect.result),
          ServerOwnership.acquireServerOwnership(paths).pipe(Effect.result),
        ],
        { concurrency: "unbounded" },
      );
      assert.equal(attempts.filter((result) => result._tag === "Success").length, 1);
      const refused = attempts.find((result) => result._tag === "Failure");
      assert.equal(refused?.failure._tag, "ServerAlreadyRunningError");
    }).pipe(Effect.scoped, Effect.provide(layerOwnership)),
  );

  it.effect("refuses a second owner without touching its record, then allows a restart", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "starter-owner-" });
      const paths = { stateDir: root, runtimeStatePath: path.join(root, "server-runtime.json") };
      const state = yield* makeState;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const owner = yield* ServerOwnership.acquireServerOwnership(paths);
          yield* owner.publish(state);
          const before = yield* fs.readFileString(paths.runtimeStatePath);
          const refused = yield* ServerOwnership.acquireServerOwnership(paths).pipe(Effect.flip);
          assert.equal(refused._tag, "ServerAlreadyRunningError");
          assert.include(refused.message, "do not delete it while a server is running");
          assert.equal(yield* fs.readFileString(paths.runtimeStatePath), before);
        }),
      );
      assert.isFalse(yield* fs.exists(paths.runtimeStatePath));
      yield* Effect.scoped(ServerOwnership.acquireServerOwnership(paths));
    }).pipe(Effect.scoped, Effect.provide(layerOwnership)),
  );
});
