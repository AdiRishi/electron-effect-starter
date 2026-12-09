import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { removeSharedWriteAccess } from "./linux-after-pack.ts";

it.layer(NodeServices.layer)("linux-after-pack", (it) => {
  it.effect("removes group and other write access without following symlinks", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "starter-after-pack-" });
      const app = path.join(root, "app");
      const binary = path.join(app, "electron-effect-starter");
      const library = path.join(app, "lib", "libffmpeg.so");
      const outsideFile = path.join(root, "outside", "shared.txt");
      yield* fs.makeDirectory(path.dirname(library), { recursive: true });
      yield* fs.makeDirectory(path.dirname(outsideFile), { recursive: true });
      for (const file of [binary, library, outsideFile]) yield* fs.writeFileString(file, "");
      yield* fs.symlink(path.dirname(outsideFile), path.join(app, "linked"));
      yield* fs.chmod(app, 0o777);
      yield* fs.chmod(binary, 0o777);
      yield* fs.chmod(library, 0o666);
      yield* fs.chmod(outsideFile, 0o666);

      yield* Effect.promise(() => removeSharedWriteAccess(app));

      const mode = (file: string) => Effect.map(fs.stat(file), (info) => info.mode & 0o777);
      assert.deepStrictEqual(
        {
          app: yield* mode(app),
          binary: yield* mode(binary),
          library: yield* mode(library),
          outside: yield* mode(outsideFile),
        },
        { app: 0o755, binary: 0o755, library: 0o644, outside: 0o666 },
      );
    }).pipe(Effect.scoped),
  );
});
