import { playwright } from "@vitest/browser-playwright";
import { defineConfig, mergeConfig } from "vitest/config";

import viteConfig from "./vite.config.ts";

export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      projects: [
        {
          extends: true,
          test: {
            name: "unit",
            include: ["src/**/*.test.{ts,tsx}"],
            exclude: ["src/**/*.browser.test.{ts,tsx}"],
            environment: "node",
          },
        },
        {
          extends: true,
          optimizeDeps: {
            include: ["@ui-sdk/react/agent", "effect/http/FetchHttpClient"],
          },
          test: {
            name: "browser",
            include: ["src/**/*.browser.test.{ts,tsx}"],
            setupFiles: ["./test/browserSetup.ts"],
            browser: {
              enabled: true,
              headless: true,
              provider: playwright(),
              instances: [{ browser: "chromium" }],
              screenshotFailures: false,
            },
          },
        },
      ],
    },
  }),
);
