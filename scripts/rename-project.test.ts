import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  ProjectAppId,
  ProjectName,
  ProjectTitle,
  renameProject,
  titleFromName,
} from "./rename-project.ts";

const isProjectName = Schema.is(ProjectName);
const isProjectTitle = Schema.is(ProjectTitle);
const isProjectAppId = Schema.is(ProjectAppId);

const identity = { name: "acme-notes", title: "Acme Notes", appId: "com.acme.notes" };

describe("titleFromName", () => {
  it("title-cases each word of a kebab-case name", () => {
    assert.strictEqual(titleFromName("my-cool-app"), "My Cool App");
    assert.strictEqual(titleFromName("app-2go"), "App 2go");
  });
});

describe("rename inputs", () => {
  it("accepts kebab-case names and rejects anything else", () => {
    assert.isTrue(isProjectName("my-app2"));
    for (const name of ["My-App", "2fast", "-app", "app-", "a--b", "my app", ""]) {
      assert.isFalse(isProjectName(name), name);
    }
  });

  it("accepts words separated by single spaces as a title", () => {
    assert.isTrue(isProjectTitle("Acme Notes 2"));
    for (const title of ["", " Acme", "Acme  Notes", "Acme's Notes", "Acme-Notes"]) {
      assert.isFalse(isProjectTitle(title), title);
    }
  });

  it("accepts reverse-DNS app IDs of two or more segments", () => {
    assert.isTrue(isProjectAppId("com.acme.my-app"));
    for (const appId of ["com", "Com.Acme", ".com.acme", "com.", "com..acme", "com.2acme"]) {
      assert.isFalse(isProjectAppId(appId), appId);
    }
  });
});

it.layer(NodeServices.layer)("renameProject", (it) => {
  const git = (cwd: string, args: ReadonlyArray<string>) =>
    Effect.flatMap(Effect.service(ChildProcessSpawner.ChildProcessSpawner), (spawner) =>
      spawner.exitCode(ChildProcess.make("git", args, { cwd })),
    );

  it.effect("rewrites every name shape in tracked regular text files outside repos/", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "starter-rename-" });
      const write = (file: string, content: string | Uint8Array) =>
        Effect.andThen(
          fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }),
          typeof content === "string"
            ? fs.writeFileString(path.join(root, file), content)
            : fs.writeFile(path.join(root, file), content),
        );
      const read = (file: string) => fs.readFileString(path.join(root, file));
      const binary = new Uint8Array([0, ...new TextEncoder().encode("electron-effect-starter")]);

      yield* write("package.json", `{ "name": "electron-effect-starter" }\n`);
      yield* write(
        "scripts/build.ts",
        [
          `appId: "com.example.electron-effect-starter",`,
          `productName: "Electron Effect Starter",`,
          `artifactName: "Electron-Effect-Starter-\${version}.\${ext}",`,
          `home: "~/.electron-effect-starter",`,
          "",
        ].join("\n"),
      );
      yield* write("assets/icon.bin", binary);
      yield* write("repos/effect/README.md", "electron-effect-starter\n");
      yield* fs.symlink(path.join(root, "repos"), path.join(root, "linked-repos"));
      yield* git(root, ["init", "--quiet"]);
      yield* git(root, ["add", "--all"]);
      yield* write("untracked.txt", "electron-effect-starter\n");

      const changed = yield* renameProject({ root, identity });

      assert.deepStrictEqual(changed.toSorted(), ["package.json", "scripts/build.ts"]);
      assert.strictEqual(yield* read("package.json"), `{ "name": "acme-notes" }\n`);
      assert.strictEqual(
        yield* read("scripts/build.ts"),
        [
          `appId: "com.acme.notes",`,
          `productName: "Acme Notes",`,
          `artifactName: "Acme-Notes-\${version}.\${ext}",`,
          `home: "~/.acme-notes",`,
          "",
        ].join("\n"),
      );
      assert.deepStrictEqual(
        [...(yield* fs.readFile(path.join(root, "assets/icon.bin")))],
        [...binary],
      );
      assert.strictEqual(yield* read("repos/effect/README.md"), "electron-effect-starter\n");
      assert.strictEqual(yield* read("untracked.txt"), "electron-effect-starter\n");
    }).pipe(Effect.scoped),
  );

  it.effect("rewrites its own constants so a second rename starts from the new name", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "starter-rename-" });
      const script = path.join(root, "scripts", "rename-project.ts");
      yield* fs.makeDirectory(path.dirname(script), { recursive: true });
      yield* fs.copyFile(path.join(import.meta.dirname, "rename-project.ts"), script);
      yield* git(root, ["init", "--quiet"]);
      yield* git(root, ["add", "--all"]);

      yield* renameProject({ root, identity });

      const source = yield* fs.readFileString(script);
      assert.include(source, `const OLD_NAME = "acme-notes";`);
      assert.include(source, `const OLD_TITLE = "Acme Notes";`);
      assert.include(source, `const OLD_HYPHENATED_TITLE = "Acme-Notes";`);
      assert.include(source, `const OLD_APP_ID = "com.acme.notes";`);
    }).pipe(Effect.scoped),
  );
});
