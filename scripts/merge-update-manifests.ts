#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command } from "effect/cli";

import {
  mergeUpdateManifests,
  parseUpdateManifest,
  serializeUpdateManifest,
} from "./lib/update-manifest.ts";

/**
 * electron-builder names the macOS feed `latest-mac.yml` for every arch. The release job suffixes
 * the x64 copy (`latest-mac-x64.yml`) so both survive the artifact upload. Linux feeds carry the
 * arch in their names, and Windows builds one arch, so their feeds pass through untouched.
 */
const MAC_MANIFEST = "latest-mac.yml";
const MAC_X64_MANIFEST = "latest-mac-x64.yml";
const MAC_LABEL = "macOS";

export class UpdateManifestPlanError extends Schema.TaggedError<
  UpdateManifestPlanError,
  { readonly brand: unique symbol }
>()("UpdateManifestPlanError", {
  releaseAssetsDir: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return `Cannot plan updater manifest merges in ${this.releaseAssetsDir}: ${this.detail}`;
  }
}

/** A release without both macOS architectures, such as an unsigned one, has nothing to merge. */
const hasMacManifestPair = Effect.fn("hasMacManifestPair")(function* (
  releaseAssetsDir: string,
  fileNames: ReadonlyArray<string>,
) {
  const hasPrimary = fileNames.includes(MAC_MANIFEST);
  const hasSecondary = fileNames.includes(MAC_X64_MANIFEST);
  if (!hasPrimary && !hasSecondary) return false;
  if (!hasPrimary || !hasSecondary) {
    return yield* new UpdateManifestPlanError({
      releaseAssetsDir,
      detail: `the ${MAC_LABEL} feed is missing ${hasPrimary ? MAC_X64_MANIFEST : MAC_MANIFEST}.`,
    });
  }
  return true;
});

export const mergeReleaseUpdateManifests = Effect.fn("mergeReleaseUpdateManifests")(function* (
  releaseAssetsDirArg: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const releaseAssetsDir = path.resolve(releaseAssetsDirArg);
  if (!(yield* hasMacManifestPair(releaseAssetsDir, yield* fs.readDirectory(releaseAssetsDir)))) {
    return;
  }

  const primaryPath = path.join(releaseAssetsDir, MAC_MANIFEST);
  const secondaryPath = path.join(releaseAssetsDir, MAC_X64_MANIFEST);
  const primary = yield* parseUpdateManifest(
    yield* fs.readFileString(primaryPath),
    primaryPath,
    MAC_LABEL,
  );
  const secondary = yield* parseUpdateManifest(
    yield* fs.readFileString(secondaryPath),
    secondaryPath,
    MAC_LABEL,
  );
  const merged = yield* mergeUpdateManifests(primary, secondary, MAC_LABEL);
  yield* fs.writeFileString(primaryPath, serializeUpdateManifest(merged));
  yield* fs.remove(secondaryPath);
  yield* Effect.logInfo(`[merge-update-manifests] ${MAC_MANIFEST}`);
});

const mergeUpdateManifestsCommand = Command.make(
  "merge-update-manifests",
  {
    releaseAssetsDir: Argument.String("release-assets-dir").pipe(
      Argument.withDescription("Directory holding every desktop release artifact."),
    ),
  },
  ({ releaseAssetsDir }) => mergeReleaseUpdateManifests(releaseAssetsDir),
).pipe(
  Command.withDescription("Merge the per-architecture macOS updater manifests into one feed."),
);

if (import.meta.main) {
  Command.run(mergeUpdateManifestsCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
