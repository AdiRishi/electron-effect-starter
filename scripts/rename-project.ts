#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const OLD_NAME = "electron-effect-starter";
const OLD_TITLE = "Electron Effect Starter";
const OLD_HYPHENATED_TITLE = "Electron-Effect-Starter";
const OLD_APP_ID = "com.example.electron-effect-starter";

// The rename runs once, so it removes itself and its package.json entry afterwards.
const SELF_FILES = ["scripts/rename-project.ts", "scripts/rename-project.test.ts"];
const SELF_SCRIPT = "rename";

/** Package name, data directory, URL scheme and Linux executable. */
export const ProjectName = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/, {
    expected: "a kebab-case name such as my-app",
  }),
);

/** Product name in window titles, menus and installers. */
export const ProjectTitle = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9]+(?: [A-Za-z0-9]+)*$/, {
    expected: "letters and digits in words separated by single spaces, such as My App",
  }),
);

/** Reverse-DNS bundle and application user model ID. */
export const ProjectAppId = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/, {
    expected: "a reverse-DNS ID such as com.acme.my-app",
  }),
);

export interface ProjectIdentity {
  readonly name: string;
  readonly title: string;
  readonly appId: string;
}

export class RenameProjectGitError extends Schema.TaggedError<
  RenameProjectGitError,
  { readonly brand: unique symbol }
>()("RenameProjectGitError", { exitCode: Schema.Number }) {
  override get message(): string {
    return `git ls-files exited with code ${this.exitCode}. Run the rename from a git checkout.`;
  }
}

/** "my-cool-app" becomes "My Cool App". */
export const titleFromName = (name: string): string =>
  name
    .split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");

// The app ID contains the name, so it goes first.
export const renameText = (text: string, identity: ProjectIdentity): string =>
  text
    .replaceAll(OLD_APP_ID, identity.appId)
    .replaceAll(OLD_HYPHENATED_TITLE, identity.title.replaceAll(" ", "-"))
    .replaceAll(OLD_TITLE, identity.title)
    .replaceAll(OLD_NAME, identity.name);

const utf8 = new TextDecoder();

const listTrackedFiles = Effect.fn("renameProject.listTrackedFiles")(function* (root: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(
      "git",
      [
        "ls-files",
        "-z",
        "--stage",
        "--",
        ".",
        ":(exclude)repos",
        ...SELF_FILES.map((file) => `:(exclude)${file}`),
      ],
      { cwd: root, stderr: "inherit" },
    ),
  );
  const [stdout, exitCode] = yield* Effect.all(
    [Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode],
    { concurrency: "unbounded" },
  );
  if (exitCode !== 0) {
    return yield* new RenameProjectGitError({ exitCode });
  }
  // Each entry is "<mode> <object> <stage>\t<path>". Symlinks (120000) and submodules (160000)
  // are not files to rewrite.
  return stdout.split("\0").flatMap((entry) => {
    const tab = entry.indexOf("\t");
    const mode = entry.slice(0, entry.indexOf(" "));
    return mode === "100644" || mode === "100755" ? [entry.slice(tab + 1)] : [];
  });
}, Effect.scoped);

const PackageJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown), {
  space: 2,
});
const decodePackageJson = Schema.decodeEffect(PackageJson);
const encodePackageJson = Schema.encodeEffect(PackageJson);
const decodeScripts = Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.String));

const removeSelf = Effect.fn("renameProject.removeSelf")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const file of SELF_FILES) yield* fs.remove(path.join(root, file));
  const packageJsonPath = path.join(root, "package.json");
  const packageJson = yield* decodePackageJson(yield* fs.readFileString(packageJsonPath));
  const { [SELF_SCRIPT]: _rename, ...scripts } = yield* decodeScripts(packageJson.scripts);
  yield* fs.writeFileString(
    packageJsonPath,
    `${yield* encodePackageJson({ ...packageJson, scripts })}\n`,
  );
});

/**
 * Rewrites every git-tracked text file under `root` outside `repos/`, then deletes this script, its
 * test and its package.json entry. Returns the paths it rewrote.
 */
export const renameProject = Effect.fn("renameProject")(function* (input: {
  readonly root: string;
  readonly identity: ProjectIdentity;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const changed: Array<string> = [];
  for (const file of yield* listTrackedFiles(input.root)) {
    const absolute = path.join(input.root, file);
    const bytes = yield* fs.readFile(absolute);
    // Git's own heuristic: a NUL byte marks a binary file.
    if (bytes.includes(0)) continue;
    const before = utf8.decode(bytes);
    const after = renameText(before, input.identity);
    if (after === before) continue;
    yield* fs.writeFileString(absolute, after);
    changed.push(file);
  }
  yield* removeSelf(input.root);
  return changed;
});

const RepoRoot = Effect.flatMap(Effect.service(Path.Path), (path) =>
  path.fromFileUrl(new URL("..", import.meta.url)),
);

const renameProjectCli = Command.make("rename", {
  name: Argument.String("name").pipe(
    Argument.withSchema(ProjectName),
    Argument.withDescription("New kebab-case project name, such as my-app."),
  ),
  appId: Flag.String("app-id").pipe(
    Flag.withSchema(ProjectAppId),
    Flag.withDescription("New reverse-DNS app ID, such as com.acme.my-app."),
  ),
  title: Flag.String("title").pipe(
    Flag.withSchema(ProjectTitle),
    Flag.withDescription("New product name. Defaults to the name in title case."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription(
    `Rename the project from ${OLD_NAME} in every git-tracked text file outside repos/.`,
  ),
  Command.withHandler(
    Effect.fn("renameProject.cli")(function* (input) {
      const identity: ProjectIdentity = {
        name: input.name,
        appId: input.appId,
        title: Option.getOrElse(input.title, () => titleFromName(input.name)),
      };
      yield* Effect.logInfo(
        `[rename] ${OLD_NAME} -> ${identity.name}, ${OLD_TITLE} -> ${identity.title}, ${OLD_APP_ID} -> ${identity.appId}`,
      );
      const changed = yield* renameProject({ root: yield* RepoRoot, identity });
      for (const file of changed) yield* Effect.logInfo(`[rename] updated ${file}`);
      yield* Effect.logInfo(
        `[rename] Updated ${changed.length} files and removed the rename script. Run pnpm fmt, then pnpm test.`,
      );
    }),
  ),
);

if (import.meta.main) {
  Command.run(renameProjectCli, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.mergeAll(Logger.layer([Logger.consolePretty()]), NodeServices.layer)),
    NodeRuntime.runMain,
  );
}
