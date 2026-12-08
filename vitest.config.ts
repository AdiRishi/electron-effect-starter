import * as NodeURL from "node:url";
import { defineConfig } from "vitest/config";

export const TEST_EXCLUDE = [
  "**/repos/**",
  "**/.data/**",
  "**/node_modules/**",
  "**/dist/**",
  "**/dist-electron/**",
  "**/release/**",
  "**/.{idea,git,cache,output,temp}/**",
];

export const sharedTestConfig = {
  environment: "node" as const,
  exclude: TEST_EXCLUDE,
  hookTimeout: 60_000,
  testTimeout: 60_000,
  allowOnly: !process.env.CI,
  retry: 0,
  fakeTimers: {
    toFake: [
      "setTimeout" as const,
      "clearTimeout" as const,
      "setInterval" as const,
      "clearInterval" as const,
      "setImmediate" as const,
      "clearImmediate" as const,
      "Date" as const,
      "performance" as const,
      "requestAnimationFrame" as const,
      "cancelAnimationFrame" as const,
      "requestIdleCallback" as const,
      "cancelIdleCallback" as const,
    ],
  },
  setupFiles: [
    NodeURL.fileURLToPath(new URL("./packages/shared/src/testing/longTempDir.ts", import.meta.url)),
    NodeURL.fileURLToPath(new URL("./packages/shared/src/testing/starterEnv.ts", import.meta.url)),
  ],
};

export default defineConfig({
  test: {
    ...sharedTestConfig,
    projects: [
      "apps/desktop",
      "apps/server",
      "apps/web",
      "packages/client-runtime",
      "packages/contracts",
      "packages/shared",
      "tooling/oxlint-plugin",
      "scripts",
    ],
  },
});
