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

export interface UpdateManifestMergePlan {
  readonly platform: UpdateManifestPlatform;
  readonly primary: string;
  readonly secondary: string;
  readonly output: string;
}

export class UpdateManifestPlanError extends Schema.TaggedError<UpdateManifestPlanError>()(
  "UpdateManifestPlanError",
  {
    releaseAssetsDir: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `Cannot plan updater manifest merges in ${this.releaseAssetsDir}: ${this.detail}`;
  }
}

const pairArchitectures = Effect.fn("pairArchitectures")(function* (input: {
  readonly releaseAssetsDir: string;
  readonly platform: UpdateManifestPlatform;
  readonly arm64: ReadonlyMap<string, string>;
  readonly x64: ReadonlyMap<string, string>;
}) {
  const pairs: Array<{ readonly channel: string; readonly arm64: string; readonly x64: string }> =
    [];
  for (const channel of [...new Set([...input.arm64.keys(), ...input.x64.keys()])].toSorted()) {
    const arm64 = input.arm64.get(channel);
    const x64 = input.x64.get(channel);
    if (arm64 === undefined || x64 === undefined) {
      return yield* new UpdateManifestPlanError({
        releaseAssetsDir: input.releaseAssetsDir,
        detail: `${PLATFORM_LABELS[input.platform]} channel '${channel}' is missing its ${arm64 === undefined ? "arm64" : "x64"} manifest.`,
      });
    }
    pairs.push({ channel, arm64, x64 });
  }
  return pairs;
});

/**
 * electron-builder names the macOS feed `<channel>-mac.yml` for every arch, and the Windows feed
 * `<channel>.yml`. Release jobs suffix the colliding copies (`-mac-x64.yml`, `-win-<arch>.yml`)
 * so both survive the artifact upload; this pairs them back up. Linux feeds already carry the
 * arch in their names and pass through untouched.
 */
export const planUpdateManifestMerges = Effect.fn("planUpdateManifestMerges")(function* (
  releaseAssetsDir: string,
  fileNames: ReadonlyArray<string>,
) {
  const macArm64 = new Map<string, string>();
  const macX64 = new Map<string, string>();
  const winArm64 = new Map<string, string>();
  const winX64 = new Map<string, string>();

  for (const fileName of fileNames) {
    if (fileName.startsWith("builder-debug")) continue;

    const macX64Match = /^(.+)-mac-x64\.yml$/u.exec(fileName);
    if (macX64Match?.[1] !== undefined) {
      macX64.set(macX64Match[1], fileName);
      continue;
    }
    const macArm64Match = /^(.+)-mac\.yml$/u.exec(fileName);
    if (macArm64Match?.[1] !== undefined) {
      macArm64.set(macArm64Match[1], fileName);
      continue;
    }
    const winMatch = /^(.+)-win-(arm64|x64)\.yml$/u.exec(fileName);
    if (winMatch?.[1] !== undefined) {
      (winMatch[2] === "arm64" ? winArm64 : winX64).set(winMatch[1], fileName);
    }
  }

  const macPairs = yield* pairArchitectures({
    releaseAssetsDir,
    platform: "mac",
    arm64: macArm64,
    x64: macX64,
  });
  const winPairs = yield* pairArchitectures({
    releaseAssetsDir,
    platform: "win",
    arm64: winArm64,
    x64: winX64,
  });

  const plans = [
    ...macPairs.map(({ arm64, x64 }): UpdateManifestMergePlan => ({
      platform: "mac",
      primary: arm64,
      secondary: x64,
      output: arm64,
    })),
    ...winPairs.map(({ channel, arm64, x64 }): UpdateManifestMergePlan => ({
      platform: "win",
      primary: x64,
      secondary: arm64,
      output: `${channel}.yml`,
    })),
  ];
  if (plans.length === 0) {
    return yield* new UpdateManifestPlanError({
      releaseAssetsDir,
      detail: "no per-architecture updater manifests were found.",
    });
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
    "Merge per-architecture macOS and Windows updater manifests into one feed per channel.",
  ),
);

if (import.meta.main) {
  Command.run(mergeUpdateManifestsCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
