import { defineConfig } from "tsdown";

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
});
