import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    setupFiles: [
      "../../packages/shared/src/testing/longTempDir.ts",
      "../../packages/shared/src/testing/starterEnv.ts",
    ],
    hookTimeout: 60_000,
    testTimeout: 60_000,
  },
});
