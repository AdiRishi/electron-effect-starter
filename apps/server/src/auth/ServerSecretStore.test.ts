import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";

const layer = ServerSecretStore.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest()),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("an empty secret file is replaced with a full-length secret", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { secretsDir } = yield* ServerConfig.ServerConfig;
    const secretFile = path.join(secretsDir, "signing.bin");
    yield* fs.writeFile(secretFile, new Uint8Array());

    const secret = yield* ServerSecretStore.ServerSecretStore.use((store) =>
      store.getOrCreateRandom("signing", 32),
    );
    const again = yield* ServerSecretStore.ServerSecretStore.use((store) =>
      store.getOrCreateRandom("signing", 32),
    );

    assert.strictEqual(secret.byteLength, 32);
    assert.deepStrictEqual(yield* fs.readFile(secretFile), secret);
    assert.deepStrictEqual(again, secret);
  }).pipe(Effect.provide(layer)),
);
