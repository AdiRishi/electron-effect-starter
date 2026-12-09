import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as YAML from "yaml";

import { mergeReleaseUpdateManifests } from "./merge-update-manifests.ts";

const macArm64 = `version: 1.2.0
files:
  - url: Electron-Effect-Starter-1.2.0-arm64.zip
    sha512: arm64zip
    size: 125621344
  - url: Electron-Effect-Starter-1.2.0-arm64.dmg
    sha512: arm64dmg
    size: 131754935
path: Electron-Effect-Starter-1.2.0-arm64.zip
sha512: arm64zip
releaseDate: '2026-03-07T10:32:14.587Z'
`;

const macX64 = `version: 1.2.0
files:
  - url: Electron-Effect-Starter-1.2.0-x64.zip
    sha512: x64zip
    size: 132000112
  - url: Electron-Effect-Starter-1.2.0-x64.dmg
    sha512: x64dmg
    size: 138148807
path: Electron-Effect-Starter-1.2.0-x64.zip
sha512: x64zip
releaseDate: '2026-03-07T10:36:07.540Z'
`;

const winManifest = (version: string, arch: string) => `version: ${version}
files:
  - url: Electron-Effect-Starter-${version}-${arch}.exe
    sha512: ${arch}exe
    size: 1
path: Electron-Effect-Starter-${version}-${arch}.exe
sha512: ${arch}exe
releaseDate: '2026-03-07T10:32:14.587Z'
`;

const linuxManifest = `version: 1.2.0
files:
  - url: Electron-Effect-Starter-x86_64.AppImage
    sha512: linux
    size: 1
releaseDate: '2026-03-07T10:32:14.587Z'
`;

const withReleaseDir = (files: Record<string, string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "starter-manifests-" });
    for (const [name, contents] of Object.entries(files)) {
      yield* fs.writeFileString(path.join(dir, name), contents);
    }
    return dir;
  });

const readYaml = (dir: string, name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return YAML.parse(yield* fs.readFileString(path.join(dir, name))) as {
      readonly version: string;
      readonly releaseDate: string;
      readonly files: ReadonlyArray<{ readonly url: string }>;
      readonly path?: string;
    };
  });

it.layer(NodeServices.layer)("merge-update-manifests", (it) => {
  describe("mergeReleaseUpdateManifests", () => {
    it.effect("merges both macOS architectures into the feed electron-updater reads", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* withReleaseDir({
          "latest-mac.yml": macArm64,
          "latest-mac-x64.yml": macX64,
          "latest-linux.yml": linuxManifest,
        });

        yield* mergeReleaseUpdateManifests(dir);

        const merged = yield* readYaml(dir, "latest-mac.yml");
        assert.equal(merged.version, "1.2.0");
        assert.equal(merged.releaseDate, "2026-03-07T10:36:07.540Z");
        assert.deepStrictEqual(
          merged.files.map((file) => file.url),
          [
            "Electron-Effect-Starter-1.2.0-arm64.zip",
            "Electron-Effect-Starter-1.2.0-arm64.dmg",
            "Electron-Effect-Starter-1.2.0-x64.zip",
            "Electron-Effect-Starter-1.2.0-x64.dmg",
          ],
        );
        assert.equal(merged.path, undefined);
        assert.deepStrictEqual((yield* fs.readDirectory(dir)).toSorted(), [
          "latest-linux.yml",
          "latest-mac.yml",
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("merges both Windows architectures into latest.yml", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* withReleaseDir({
          "latest-mac.yml": macArm64,
          "latest-mac-x64.yml": macX64,
          "latest-win-arm64.yml": winManifest("1.3.0", "arm64"),
          "latest-win-x64.yml": winManifest("1.3.0", "x64"),
          "builder-debug-win-x64.yml": "x64:\n  firstOrDefaultFilePatterns: []\n",
        });

        yield* mergeReleaseUpdateManifests(dir);

        const merged = yield* readYaml(dir, "latest.yml");
        assert.deepStrictEqual(
          merged.files.map((file) => file.url),
          ["Electron-Effect-Starter-1.3.0-x64.exe", "Electron-Effect-Starter-1.3.0-arm64.exe"],
        );
        assert.deepStrictEqual((yield* fs.readDirectory(dir)).toSorted(), [
          "builder-debug-win-x64.yml",
          "latest-mac.yml",
          "latest.yml",
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("keeps a version string that YAML would otherwise read as a number", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* withReleaseDir({
          "latest-win-arm64.yml": winManifest("'1.10'", "arm64"),
          "latest-win-x64.yml": winManifest("'1.10'", "x64"),
        });

        yield* mergeReleaseUpdateManifests(dir);

        const raw = yield* fs.readFileString(path.join(dir, "latest.yml"));
        assert.include(raw, "version: '1.10'");
      }).pipe(Effect.scoped),
    );

    it.effect("rejects a macOS feed that is missing one architecture", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* withReleaseDir({ "latest-mac.yml": macArm64 });

        const error = yield* Effect.flip(mergeReleaseUpdateManifests(dir));

        assert.equal(error._tag, "UpdateManifestPlanError");
        assert.include(error.message, "missing latest-mac-x64.yml");
        assert.deepStrictEqual(yield* fs.readDirectory(dir), ["latest-mac.yml"]);
      }).pipe(Effect.scoped),
    );

    it.effect("leaves a release without per-architecture manifests unchanged", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* withReleaseDir({
          "latest-linux.yml": linuxManifest,
          "latest.yml": winManifest("1.2.0", "x64"),
        });

        yield* mergeReleaseUpdateManifests(dir);

        assert.deepStrictEqual((yield* fs.readDirectory(dir)).toSorted(), [
          "latest-linux.yml",
          "latest.yml",
        ]);
        assert.deepStrictEqual(
          (yield* readYaml(dir, "latest.yml")).files.map((file) => file.url),
          ["Electron-Effect-Starter-1.2.0-x64.exe"],
        );
      }).pipe(Effect.scoped),
    );

    it.effect("rejects manifests from different versions", () =>
      Effect.gen(function* () {
        const dir = yield* withReleaseDir({
          "latest-win-arm64.yml": winManifest("1.2.0", "arm64"),
          "latest-win-x64.yml": winManifest("1.2.1", "x64"),
        });

        const error = yield* Effect.flip(mergeReleaseUpdateManifests(dir));

        assert.equal(error._tag, "UpdateManifestError");
        assert.include(error.message, "different versions");
      }).pipe(Effect.scoped),
    );
  });
});
