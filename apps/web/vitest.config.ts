import { playwright } from "@vitest/browser-playwright";
import { defineConfig, mergeConfig } from "vitest/config";
import type { BrowserCommand } from "vitest/node";

import { TEST_EXCLUDE } from "../../vitest.config.ts";
import viteConfig from "./vite.config.ts";

// Playwright emulates the OS color scheme for the whole page, including the test iframe.
const emulateColorScheme: BrowserCommand<[scheme: "light" | "dark" | null]> = async (
  context,
  scheme,
) => {
  await context.page.emulateMedia({ colorScheme: scheme });
};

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
            exclude: [...TEST_EXCLUDE, "src/**/*.browser.test.{ts,tsx}"],
            environment: "node",
          },
        },
        {
          extends: true,
          optimizeDeps: {
            include: [
              "@tanstack/react-router",
              "@ui-sdk/react/agent",
              "effect/http/FetchHttpClient",
            ],
          },
          test: {
            name: "browser",
            include: ["src/**/*.browser.test.{ts,tsx}"],
            exclude: TEST_EXCLUDE,
            setupFiles: ["./test/browserSetup.tsx"],
            browser: {
              enabled: true,
              headless: true,
              provider: playwright(),
              instances: [{ browser: "chromium" }],
              screenshotFailures: false,
              commands: { emulateColorScheme },
            },
          },
        },
      ],
    },
  }),
);
