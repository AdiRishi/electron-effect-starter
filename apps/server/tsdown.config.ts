import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { defineConfig } from "tsdown";

const webDist = NodePath.resolve(import.meta.dirname, "../web/dist");
const clientDir = NodePath.resolve(import.meta.dirname, "dist/client");

// nodeSqliteClient runs its reader, writer and checkpoint workers from inline sources
// (`eval: true`), so the bundle needs no separate worker entry.
export default defineConfig({
  entry: ["src/bin.ts"],
  outDir: "dist",
  format: "esm",
  platform: "node",
  target: "node24",
  fixedExtension: true,
  minify: true,
  sourcemap: true,
  clean: true,
  outputOptions: {
    keepNames: true,
  },
  deps: {
    alwaysBundle: [/^@starter\//],
  },
  banner: {
    js: "#!/usr/bin/env node\n",
  },
  // The desktop app serves the web client from dist/client, as the packaged app does.
  onSuccess: async () => {
    await NodeFSP.rm(clientDir, { recursive: true, force: true });
    const hasWebBuild = await NodeFSP.stat(webDist).then(
      (stats) => stats.isDirectory(),
      () => false,
    );
    if (hasWebBuild) await NodeFSP.cp(webDist, clientDir, { recursive: true });
  },
});
