import { defineConfig, type UserConfig } from "tsdown";

const isMainProcessExternal = (id: string) =>
  id === "electron" ||
  id.startsWith("electron/") ||
  id === "electron-updater" ||
  id === "ffi-rs" ||
  id.startsWith("ffi-rs/");

const cjs = {
  format: "cjs",
  platform: "node",
  target: "node24",
  outDir: "dist-electron",
  dts: false,
  sourcemap: true,
  fixedExtension: true,
  outputOptions: { codeSplitting: false, keepNames: true },
} satisfies UserConfig;

const mainProcessDeps = {
  alwaysBundle: (id: string) => !id.startsWith("node:") && !isMainProcessExternal(id),
  neverBundle: isMainProcessExternal,
  onlyBundle: false,
} satisfies UserConfig["deps"];

export default defineConfig([
  {
    ...cjs,
    entry: { main: "src/main.ts" },
    clean: true,
    deps: mainProcessDeps,
  },
  {
    ...cjs,
    entry: {
      "backend/DesktopBackendRecoveryWorker": "src/backend/DesktopBackendRecoveryWorker.ts",
    },
    clean: false,
    deps: mainProcessDeps,
  },
  // boot.cjs requires main.cjs and compileCache.cjs at runtime, and the packaged server runs with
  // --require compileCache.cjs. The release afterPack hook loads serverCompileCache.cjs on its own.
  // Each therefore stays a standalone single-file bundle.
  ...(
    [
      ["boot", "src/boot.ts"],
      ["compileCache", "src/compileCache.ts"],
      ["serverCompileCache", "src/serverCompileCache.ts"],
    ] as const
  ).map(([name, file]): UserConfig => ({
    ...cjs,
    entry: { [name]: file },
    clean: false,
    deps: {
      neverBundle: (id: string) => id === "./main.cjs" || id === "./compileCache.cjs",
    },
  })),
  {
    // A sandboxed preload can require only `electron`, so everything else is inlined.
    ...cjs,
    entry: { preload: "src/preload.ts" },
    clean: false,
    deps: {
      alwaysBundle: (id: string) => id !== "electron",
      neverBundle: (id: string) => id === "electron",
      onlyBundle: false,
    },
  },
]);
