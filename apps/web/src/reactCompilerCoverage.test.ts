// @effect-diagnostics nodeBuiltinImport:off - compiles the real source files on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { transform } from "oxc-transform-react";
import { describe, expect, it } from "vitest";

const sourceRoot = import.meta.dirname;

const sourceFiles = NodeFS.readdirSync(sourceRoot, { recursive: true })
  .map(String)
  .filter((file) => /\.tsx?$/.test(file))
  .filter((file) => !/\.test\.tsx?$/.test(file) && !file.endsWith(".gen.ts"))
  .filter((file) => !file.endsWith(".d.ts"))
  .toSorted();

// Lint reports most compiler bailouts, but not every one (try/finally, throw
// inside try). A skipped file still builds, just unmemoized, so check the output.
describe("React Compiler coverage", () => {
  it("finds the source files", () => {
    expect(sourceFiles).toContain("main.tsx");
  });

  it.each(sourceFiles)("compiles %s without bailouts", async (file) => {
    const absolute = NodePath.join(sourceRoot, file);
    const result = await transform(absolute, NodeFS.readFileSync(absolute, "utf8"), {
      jsx: { runtime: "automatic", development: false, refresh: false },
      reactCompiler: { reportDiagnostics: true },
    });
    expect(result.errors.map((error) => error.codeframe ?? error.message)).toEqual([]);
  });
});
