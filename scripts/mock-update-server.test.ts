import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { resolveServableFile } from "./mock-update-server.ts";

it.layer(NodeServices.layer)("mock-update-server", (it) => {
  it.effect("serves files inside the release directory and nothing outside it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "starter-mock-updates-" }),
      );
      const root = path.join(parent, "release-mock");
      yield* fs.makeDirectory(root);
      yield* fs.writeFileString(path.join(root, "latest.yml"), "version: 1.0.0\n");
      yield* fs.writeFileString(path.join(parent, "secret.txt"), "secret");
      yield* fs.symlink(path.join(parent, "secret.txt"), path.join(root, "linked.txt"));

      assert.equal(
        yield* resolveServableFile(root, "/latest.yml?x=1"),
        path.join(root, "latest.yml"),
      );
      assert.equal(yield* resolveServableFile(root, "/../secret.txt"), undefined);
      assert.equal(yield* resolveServableFile(root, "/%2e%2e/secret.txt"), undefined);
      assert.equal(yield* resolveServableFile(root, "/linked.txt"), undefined);
      assert.equal(yield* resolveServableFile(root, "/"), undefined);
      assert.equal(yield* resolveServableFile(root, "/%E0%A4%A"), undefined);
    }).pipe(Effect.scoped),
  );
});
