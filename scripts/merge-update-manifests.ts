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

type UpdateManifestPlatform = "mac" | "win";

const PLATFORM_LABELS = { mac: "macOS", win: "Windows" } as const satisfies Record<
  UpdateManifestPlatform,
  string
>;

/**
 * electron-builder names the macOS feed `latest-mac.yml` for every arch, and the Windows feed
 * `latest.yml`. Release jobs suffix the colliding copies (`latest-mac-x64.yml`,
 * `latest-win-<arch>.yml`) so both survive the artifact upload. Linux feeds already carry the
 * arch in their names and pass through untouched.
 */
const MERGES = [
  {
    platform: "mac",
    primary: "latest-mac.yml",
    secondary: "latest-mac-x64.yml",
    output: "latest-mac.yml",
  },
  {
    platform: "win",
    primary: "latest-win-x64.yml",
    secondary: "latest-win-arm64.yml",
    output: "latest.yml",
  },
] as const satisfies ReadonlyArray<{
  readonly platform: UpdateManifestPlatform;
  readonly primary: string;
  readonly secondary: string;
  readonly output: string;
}>;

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

/** A release without both architectures of a platform, such as an unsigned macOS one, has nothing to merge. */
const planUpdateManifestMerges = Effect.fn("planUpdateManifestMerges")(function* (
  releaseAssetsDir: string,
  fileNames: ReadonlyArray<string>,
) {
  const present = new Set(fileNames);
  const plans: Array<(typeof MERGES)[number]> = [];
  for (const merge of MERGES) {
    const hasPrimary = present.has(merge.primary);
    const hasSecondary = present.has(merge.secondary);
    if (!hasPrimary && !hasSecondary) continue;
    if (!hasPrimary || !hasSecondary) {
      return yield* new UpdateManifestPlanError({
        releaseAssetsDir,
        detail: `the ${PLATFORM_LABELS[merge.platform]} feed is missing ${hasPrimary ? merge.secondary : merge.primary}.`,
      });
    }
    plans.push(merge);
  }
  return plans;
});

const mergeUpdateManifestFiles = Effect.fn("mergeUpdateManifestFiles")(function* (input: {
  readonly platform: UpdateManifestPlatform;
  readonly primaryPath: string;
  readonly secondaryPath: string;
  readonly outputPath: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const label = PLATFORM_LABELS[input.platform];
  const primary = yield* parseUpdateManifest(
    yield* fs.readFileString(input.primaryPath),
    input.primaryPath,
    label,
  );
  const secondary = yield* parseUpdateManifest(
    yield* fs.readFileString(input.secondaryPath),
    input.secondaryPath,
    label,
  );
  const merged = yield* mergeUpdateManifests(primary, secondary, label);
  yield* fs.writeFileString(input.outputPath, serializeUpdateManifest(merged));
});

export const mergeReleaseUpdateManifests = Effect.fn("mergeReleaseUpdateManifests")(function* (
  releaseAssetsDirArg: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const releaseAssetsDir = path.resolve(releaseAssetsDirArg);
  const plans = yield* planUpdateManifestMerges(
    releaseAssetsDir,
    yield* fs.readDirectory(releaseAssetsDir),
  );

  yield* Effect.forEach(
    plans,
    Effect.fnUntraced(function* (plan) {
      const primaryPath = path.join(releaseAssetsDir, plan.primary);
      const secondaryPath = path.join(releaseAssetsDir, plan.secondary);
      const outputPath = path.join(releaseAssetsDir, plan.output);
      yield* mergeUpdateManifestFiles({
        platform: plan.platform,
        primaryPath,
        secondaryPath,
        outputPath,
      });
      for (const consumed of [primaryPath, secondaryPath]) {
        if (consumed !== outputPath) yield* fs.remove(consumed);
      }
      yield* Effect.logInfo(`[merge-update-manifests] ${plan.output}`);
    }),
    { discard: true },
  );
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
  Command.withDescription(
    "Merge per-architecture macOS and Windows updater manifests into one feed per platform.",
  ),
);

if (import.meta.main) {
  Command.run(mergeUpdateManifestsCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
