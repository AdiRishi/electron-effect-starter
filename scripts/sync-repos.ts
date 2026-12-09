#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import { ChildProcess } from "effect/process";
import * as YAML from "yaml";

const EFFECT_REPOSITORY = "https://github.com/Effect-TS/effect.git";
const EFFECT_PREFIX = "repos/effect";

const WorkspaceCatalog = Schema.Struct({
  catalog: Schema.Struct({ effect: Schema.String }),
});
const decodeWorkspaceCatalog = Schema.decodeUnknownEffect(WorkspaceCatalog);

export class SyncReposGitError extends Schema.TaggedError<
  SyncReposGitError,
  { readonly brand: unique symbol }
>()("SyncReposGitError", { ref: Schema.String, exitCode: Schema.Number }) {
  override get message(): string {
    return `git subtree pull of ${EFFECT_PREFIX} at ${this.ref} exited with code ${this.exitCode}.`;
  }
}

const RepoRoot = Effect.flatMap(Effect.service(Path.Path), (path) =>
  path.fromFileUrl(new URL("..", import.meta.url)),
);

/** The default ref is the release tag of the catalog's effect version, so source matches runtime. */
const resolveEffectRef = Effect.fn("syncRepos.resolveEffectRef")(function* (latest: boolean) {
  if (latest) return "main";
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspace = yield* decodeWorkspaceCatalog(
    YAML.parse(yield* fs.readFileString(path.join(yield* RepoRoot, "pnpm-workspace.yaml"))),
  );
  return `effect@${workspace.catalog.effect}`;
});

const syncRepos = Effect.fn("syncRepos")(function* (input: {
  readonly latest: boolean;
  readonly dryRun: boolean;
}) {
  const ref = yield* resolveEffectRef(input.latest);
  const args = ["subtree", "pull", `--prefix=${EFFECT_PREFIX}`, EFFECT_REPOSITORY, ref, "--squash"];
  yield* Effect.logInfo(`[sync-repos] git ${args.join(" ")}`);
  if (input.dryRun) return;

  const exitCode = yield* ChildProcess.make("git", args, {
    cwd: yield* RepoRoot,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  }).pipe(
    Effect.flatMap((child) => child.exitCode),
    Effect.scoped,
  );
  if (exitCode !== 0) {
    return yield* new SyncReposGitError({ ref, exitCode });
  }
});

const syncReposCli = Command.make("sync-repos", {
  latest: Flag.Boolean("latest").pipe(
    Flag.withDescription("Pull Effect's main branch instead of the catalog version's tag."),
    Flag.withDefault(false),
  ),
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("Print the git command without running it."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(`Update the read-only ${EFFECT_PREFIX} git subtree.`),
  Command.withHandler(syncRepos),
);

if (import.meta.main) {
  Command.run(syncReposCli, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.mergeAll(Logger.layer([Logger.consolePretty()]), NodeServices.layer)),
    NodeRuntime.runMain,
  );
}
