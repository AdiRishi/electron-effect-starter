#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  createBuildConfig,
  DESKTOP_APP_ID,
  type CreateBuildConfigInput,
} from "./build-desktop-artifact.ts";
import { mergeReleaseUpdateManifests } from "./merge-update-manifests.ts";

/**
 * Checks the release pipeline offline: electron-builder configuration for every platform and
 * update feed, and the merge of per-architecture updater manifests the release job runs.
 */
export class ReleaseSmokeError extends Schema.TaggedError<
  ReleaseSmokeError,
  { readonly brand: unique symbol }
>()("ReleaseSmokeError", { check: Schema.String }) {
  override get message(): string {
    return `Release smoke check failed: ${this.check}`;
  }
}

const check = (condition: boolean, description: string) =>
  condition ? Effect.void : Effect.fail(new ReleaseSmokeError({ check: description }));

const configFor = (input: CreateBuildConfigInput, env: Record<string, string>) =>
  createBuildConfig(input).pipe(
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
  );

const baseInput = {
  version: "9.9.9",
  signed: false,
  mockUpdates: false,
  mockUpdateServerPort: undefined,
} as const;

const checkBuildConfigs = Effect.gen(function* () {
  const mac = yield* configFor(
    { ...baseInput, platform: "mac", target: "dmg" },
    { GITHUB_REPOSITORY: "example/electron-effect-starter" },
  );
  yield* check(mac.appId === DESKTOP_APP_ID, "the app id is set");
  yield* check(
    mac.publish === null,
    "an unsigned macOS build has no update feed, since Squirrel.Mac rejects unsigned updates",
  );
  yield* check(
    mac.afterPack.endsWith("prepare-server-compile-cache.cjs"),
    "macOS prepares the server compile cache after packing",
  );
  yield* check(
    mac.mac?.target.join(",") === "dmg,zip",
    "macOS builds a zip beside the DMG for electron-updater",
  );
  yield* check(
    mac.electronFuses.runAsNode && !mac.electronFuses.enableNodeCliInspectArguments,
    "the fuses keep runAsNode and drop inspector arguments",
  );
  yield* check(
    mac.electronFuses.resetAdHocDarwinSignature,
    "an unsigned macOS build re-signs ad hoc after the fuse flip",
  );

  const signedMac = yield* configFor(
    { ...baseInput, signed: true, platform: "mac", target: "dmg" },
    { GITHUB_REPOSITORY: "example/electron-effect-starter" },
  );
  yield* check(
    signedMac.publish?.[0]?.provider === "github",
    "a signed macOS build publishes to the GitHub release feed",
  );

  const linuxGitHub = yield* configFor(
    { ...baseInput, platform: "linux", target: "AppImage" },
    { GITHUB_REPOSITORY: "example/electron-effect-starter" },
  );
  const [githubFeed] = linuxGitHub.publish ?? [];
  yield* check(
    githubFeed?.provider === "github" &&
      githubFeed.owner === "example" &&
      githubFeed.repo === "electron-effect-starter",
    "GITHUB_REPOSITORY selects the GitHub release feed",
  );
  yield* check(
    linuxGitHub.detectUpdateChannel === false && !("channel" in (githubFeed ?? {})),
    "every build publishes to the single latest feed",
  );
  yield* check(
    linuxGitHub.appImage?.artifactName === "Electron-Effect-Starter-${arch}.${ext}",
    "a published AppImage has a versionless name so updates replace it in place",
  );
  yield* check(
    linuxGitHub.linux?.target.join(",") === "AppImage,deb",
    "Linux builds an AppImage and a deb",
  );
  yield* check(
    linuxGitHub.linux?.syncDesktopName === true,
    "the deb's desktop entry is named after the app's desktop id",
  );
  yield* check(
    linuxGitHub.toolsets?.appimage === "1.0.3",
    "AppImages use the maintained appimage toolset",
  );
  yield* check(
    linuxGitHub.afterPack.endsWith("linux-after-pack.ts"),
    "Linux clears shared write access and prepares the compile cache after packing",
  );

  const prerelease = yield* configFor(
    { ...baseInput, version: "9.9.10-beta.1", platform: "linux", target: "AppImage" },
    {
      GITHUB_REPOSITORY: "example/ignored",
      STARTER_DESKTOP_UPDATE_REPOSITORY: "example/updates",
    },
  );
  const [prereleaseFeed] = prerelease.publish ?? [];
  yield* check(
    prereleaseFeed?.provider === "github" &&
      prereleaseFeed.repo === "updates" &&
      prerelease.detectUpdateChannel === false,
    "a prerelease version still publishes to the latest feed of STARTER_DESKTOP_UPDATE_REPOSITORY",
  );

  const linuxLocal = yield* configFor({ ...baseInput, platform: "linux", target: "AppImage" }, {});
  yield* check(
    linuxLocal.appImage === undefined,
    "an AppImage without a feed keeps the version in its name",
  );

  const winMock = yield* configFor(
    {
      ...baseInput,
      platform: "win",
      target: "nsis",
      mockUpdates: true,
      mockUpdateServerPort: 4123,
    },
    {},
  );
  const [mockFeed] = winMock.publish ?? [];
  yield* check(
    mockFeed?.provider === "generic" && mockFeed.url === "http://localhost:4123",
    "--mock-updates points the feed at the mock update server",
  );
  yield* check(
    winMock.nsis?.differentialPackage === true &&
      winMock.nsis.include === "apps/desktop/resources/installer.nsh",
    "NSIS builds differential packages with the custom installer script",
  );
  yield* check(!winMock.electronFuses.resetAdHocDarwinSignature, "only macOS re-signs ad hoc");
});

const manifest = (input: {
  readonly version: string;
  readonly files: ReadonlyArray<string>;
  readonly releaseDate: string;
}) =>
  [
    `version: ${input.version}`,
    "files:",
    ...input.files.flatMap((url) => [`  - url: ${url}`, `    sha512: ${url}-sha`, "    size: 1"]),
    `path: ${input.files[0]}`,
    `sha512: ${input.files[0]}-sha`,
    `releaseDate: '${input.releaseDate}'`,
    "",
  ].join("\n");

const checkManifestMerge = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "starter-release-smoke-" });
  const write = (name: string, contents: string) =>
    fs.writeFileString(path.join(dir, name), contents);
  const name = (arch: string, ext: string) => `Electron-Effect-Starter-9.9.9-${arch}.${ext}`;

  yield* write(
    "latest-mac.yml",
    manifest({
      version: "9.9.9",
      files: [name("arm64", "zip"), name("arm64", "dmg")],
      releaseDate: "2026-03-08T10:32:14.587Z",
    }),
  );
  yield* write(
    "latest-mac-x64.yml",
    manifest({
      version: "9.9.9",
      files: [name("x64", "zip"), name("x64", "dmg")],
      releaseDate: "2026-03-08T10:36:07.540Z",
    }),
  );
  for (const arch of ["arm64", "x64"]) {
    yield* write(
      `latest-win-${arch}.yml`,
      manifest({
        version: "9.9.9",
        files: [name(arch, "exe")],
        releaseDate: "2026-03-08T10:32:14.587Z",
      }),
    );
  }
  yield* write(
    "latest-linux.yml",
    manifest({
      version: "9.9.9",
      files: ["Electron-Effect-Starter-x86_64.AppImage"],
      releaseDate: "2026-03-08T10:32:14.587Z",
    }),
  );

  yield* mergeReleaseUpdateManifests(dir);

  const macFeed = yield* fs.readFileString(path.join(dir, "latest-mac.yml"));
  const winFeed = yield* fs.readFileString(path.join(dir, "latest.yml"));
  yield* check(
    macFeed.includes(name("arm64", "zip")) && macFeed.includes(name("x64", "zip")),
    "latest-mac.yml lists both macOS architectures",
  );
  yield* check(
    winFeed.includes(name("arm64", "exe")) && winFeed.includes(name("x64", "exe")),
    "latest.yml lists both Windows architectures",
  );
  yield* check(!macFeed.includes("path:"), "the merged feed drops the single-file path field");
  const remaining = (yield* fs.readDirectory(dir)).toSorted().join(",");
  yield* check(
    remaining === "latest-linux.yml,latest-mac.yml,latest.yml",
    `the per-architecture manifests are removed and Linux passes through (left: ${remaining})`,
  );
}).pipe(Effect.scoped);

export const releaseSmoke = Effect.gen(function* () {
  yield* checkBuildConfigs;
  yield* checkManifestMerge;
  yield* Effect.logInfo("Release smoke checks passed.");
});

if (import.meta.main) {
  releaseSmoke.pipe(
    Effect.provide(Layer.mergeAll(Logger.layer([Logger.consolePretty()]), NodeServices.layer)),
    NodeRuntime.runMain,
  );
}
