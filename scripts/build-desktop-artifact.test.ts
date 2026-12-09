import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  BuildCommandFailedError,
  buildDesktopBundles,
  createBuildConfig,
  readWorkspaceConfig,
} from "./build-desktop-artifact.ts";
import {
  ReleasePackageManifestError,
  releasePackageFiles,
} from "./update-release-package-versions.ts";

it.live(
  "builds web, server and desktop with the resolved version, restores changed manifests and preserves edits to matching ones",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "starter-desktop-build-version-" });
      const packageJson = `{
        "name": "desktop-version-fixture",
        "version": "0.0.42",
        "scripts": { "build": "node build.cjs" }
      }`;
      yield* fs.writeFileString(path.join(root, "package.json"), packageJson);
      const version = "0.0.43";
      const matchingPath = "apps/web/package.json";
      const originals = releasePackageFiles.map((relativePath, index) => ({
        relativePath,
        contents: `{ "version": "${relativePath === matchingPath ? version : `0.0.${index + 1}`}", "name": "${relativePath}" }\r\n`,
      }));
      const afterBuild = originals.map(({ relativePath, contents }) => ({
        relativePath,
        contents:
          relativePath === matchingPath
            ? `${JSON.stringify({ version, name: matchingPath, description: "edited during compilation" })}\n`
            : contents,
      }));
      for (const { relativePath, contents } of originals) {
        const filePath = path.join(root, relativePath);
        yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
        yield* fs.writeFileString(filePath, contents);
      }
      yield* fs.writeFileString(
        path.join(root, "build.cjs"),
        `require("node:fs").writeFileSync("version.txt", [
          require("./apps/server/package.json").version,
          require("./apps/desktop/package.json").version,
          require("./apps/web/package.json").version
        ].join("\\n"));
        const manifest = require("./${matchingPath}");
        manifest.description = "edited during compilation";
        require("node:fs").writeFileSync("${matchingPath}", JSON.stringify(manifest) + "\\n");`,
      );
      yield* buildDesktopBundles(root, version);
      assert.equal(
        yield* fs.readFileString(path.join(root, "version.txt")),
        [version, version, version].join("\n"),
      );
      for (const { relativePath, contents } of afterBuild) {
        assert.equal(yield* fs.readFileString(path.join(root, relativePath)), contents);
      }
      assert.equal(yield* fs.readFileString(path.join(root, "package.json")), packageJson);
      yield* fs.writeFileString(path.join(root, "build.cjs"), "process.exit(1);");
      const failure = yield* Effect.flip(buildDesktopBundles(root, "0.0.44"));
      assert.instanceOf(failure, BuildCommandFailedError);
      for (const { relativePath, contents } of afterBuild) {
        assert.equal(yield* fs.readFileString(path.join(root, relativePath)), contents);
      }
      const invalidPath = releasePackageFiles[releasePackageFiles.length - 1]!;
      yield* fs.writeFileString(path.join(root, invalidPath), "invalid manifest");
      // A successful child would leave a marker if partial alignment accidentally starts it.
      yield* fs.writeFileString(
        path.join(root, "build.cjs"),
        'require("node:fs").writeFileSync("unexpected-build.txt", "started");',
      );
      const alignmentFailure = yield* Effect.flip(buildDesktopBundles(root, "0.0.44"));
      assert.instanceOf(alignmentFailure, ReleasePackageManifestError);
      for (const { relativePath, contents } of afterBuild) {
        assert.equal(
          yield* fs.readFileString(path.join(root, relativePath)),
          relativePath === invalidPath ? "invalid manifest" : contents,
        );
      }
      assert.isFalse(yield* fs.exists(path.join(root, "unexpected-build.txt")));
      assert.isFalse(yield* fs.exists(path.join(root, ".desktop-build.lock")));
      assert.equal(yield* fs.readFileString(path.join(root, "package.json")), packageJson);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.layer(NodeServices.layer)("build-desktop-artifact", (it) => {
  it.effect("signs Windows builds with Azure Trusted Signing", () =>
    Effect.gen(function* () {
      const winConfig = (signed: boolean) =>
        createBuildConfig({
          platform: "win",
          target: "nsis",
          version: "1.2.3",
          signed,
          mockUpdates: false,
          mockUpdateServerPort: undefined,
        }).pipe(Effect.map((config) => config.win));

      assert.deepStrictEqual((yield* winConfig(true))?.azureSignOptions, {
        publisherName: "Acme",
        endpoint: "https://eus.codesigning.azure.net/",
        certificateProfileName: "profile",
        codeSigningAccountName: "account",
        fileDigest: "SHA256",
        timestampDigest: "SHA256",
        timestampRfc3161: "http://timestamp.acs.microsoft.com",
      });
      assert.isUndefined((yield* winConfig(false))?.azureSignOptions);
    }).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: {
              AZURE_TRUSTED_SIGNING_PUBLISHER_NAME: "Acme",
              AZURE_TRUSTED_SIGNING_ENDPOINT: "https://eus.codesigning.azure.net/",
              AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME: "profile",
              AZURE_TRUSTED_SIGNING_ACCOUNT_NAME: "account",
            },
          }),
        ),
      ),
    ),
  );

  // pnpm writes "set this to true or false" placeholders into allowBuilds when a new
  // dependency has build scripts. pnpm ignores them, but the release build decode rejects them.
  it.effect("decodes the repo allowBuilds", () => Effect.asVoid(readWorkspaceConfig()));
});
