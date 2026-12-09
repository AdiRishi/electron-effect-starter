import "vitest/browser";

declare module "vitest/browser" {
  interface BrowserCommands {
    emulateColorScheme: (scheme: "light" | "dark" | null) => Promise<void>;
  }
}
