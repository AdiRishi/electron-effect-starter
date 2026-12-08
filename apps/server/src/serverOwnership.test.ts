import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { SERVER_EXIT_CODE_STATE_DIR_OWNED } from "@starter/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";

import {
  acquireServerOwnership,
  isServerOwnershipHeld,
  ServerAlreadyRunningError,
} from "./serverOwnership.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "./serverRuntimeState.ts";

const makeStateDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "starter-owner-" });
  return { stateDir, runtimeStatePath: path.join(stateDir, "server-runtime.json") };
});

const runtimeState = makePersistedServerRuntimeState({
  config: { host: "127.0.0.1", devUrl: undefined },
  port: 4000,
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("acquireServerOwnership", (it) => {
  it.effect("refuses a second owner with the exit code supervisors do not restart", () =>
    Effect.gen(function* () {
      const paths = yield* makeStateDir;
      yield* acquireServerOwnership(paths);

      const error = yield* Effect.flip(Effect.scoped(acquireServerOwnership(paths)));

      assert.instanceOf(error, ServerAlreadyRunningError);
      assert.strictEqual(error[Runtime.errorExitCode], SERVER_EXIT_CODE_STATE_DIR_OWNED);
    }).pipe(Effect.scoped),
  );

  it.effect("release clears its runtime state and frees the directory for the next server", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* makeStateDir;

      yield* Effect.gen(function* () {
        const owner = yield* acquireServerOwnership(paths);
        yield* owner.publish(yield* runtimeState);
        assert.isTrue(yield* fs.exists(paths.runtimeStatePath));
        assert.isTrue(isServerOwnershipHeld(paths.stateDir));
      }).pipe(Effect.scoped);

      assert.isFalse(yield* fs.exists(paths.runtimeStatePath));
      assert.isFalse(isServerOwnershipHeld(paths.stateDir));
      yield* Effect.scoped(acquireServerOwnership(paths));
    }).pipe(Effect.scoped),
  );

  it.effect("release keeps a runtime state that another owner wrote", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* makeStateDir;

      yield* Effect.gen(function* () {
        yield* acquireServerOwnership(paths);
        yield* persistServerRuntimeState({
          path: paths.runtimeStatePath,
          state: { ...(yield* runtimeState), ownerId: "another-owner" },
        });
      }).pipe(Effect.scoped);

      assert.isTrue(yield* fs.exists(paths.runtimeStatePath));
    }).pipe(Effect.scoped),
  );
});
