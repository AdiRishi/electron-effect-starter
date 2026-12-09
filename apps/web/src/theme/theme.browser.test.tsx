import "../index.css";

import { toast } from "@ui-sdk/react/toast";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, onTestFinished } from "vitest";
import { commands, page } from "vitest/browser";

import { FakeDesktopBridge } from "../../test/desktopBridge.ts";
import { render } from "../../test/render.tsx";
import { type ThemePreference, themePreferenceAtom } from "./theme.ts";

const LIGHT_COLOR = "rgb(10, 20, 30)";
const DARK_COLOR = "rgb(200, 210, 220)";

function makeRegistry() {
  const registry = AtomRegistry.make();
  onTestFinished(() => {
    registry.dispose();
    delete document.documentElement.dataset.colorScheme;
  });
  return registry;
}

async function emulateOsColorScheme(scheme: "light" | "dark") {
  await commands.emulateColorScheme(scheme);
  onTestFinished(() => commands.emulateColorScheme(null));
}

const sampleColor = (element: Element) => getComputedStyle(element).color;

async function runThemeBootScript() {
  const script = document.createElement("script");
  script.src = "/theme-boot.js";
  const loaded = new Promise((resolve, reject) => {
    script.addEventListener("load", resolve);
    script.addEventListener("error", reject);
  });
  document.head.append(script);
  await loaded;
  script.remove();
}

describe("theme preference in a browser", () => {
  it("applies the choice to the document and restores it on the next load", () => {
    const registry = makeRegistry();
    expect(registry.get(themePreferenceAtom)).toBe("system");
    expect(document.documentElement.dataset.colorScheme).toBeUndefined();

    registry.set(themePreferenceAtom, "dark");
    expect(document.documentElement.dataset.colorScheme).toBe("dark");

    const nextLoad = makeRegistry();
    expect(nextLoad.get(themePreferenceAtom)).toBe("dark");

    nextLoad.set(themePreferenceAtom, "system");
    expect(document.documentElement.dataset.colorScheme).toBeUndefined();
    expect(makeRegistry().get(themePreferenceAtom)).toBe("system");
  });

  it.each<"light" | "dark">(["light", "dark"])(
    "themes the first paint with a saved %s choice",
    async (preference) => {
      makeRegistry().set(themePreferenceAtom, preference);
      delete document.documentElement.dataset.colorScheme;

      await runThemeBootScript();

      expect(document.documentElement.dataset.colorScheme).toBe(preference);
    },
  );

  it.each<[os: "light" | "dark", preference: ThemePreference, expected: string]>([
    ["light", "dark", DARK_COLOR],
    ["dark", "light", LIGHT_COLOR],
    ["dark", "system", DARK_COLOR],
    ["light", "system", LIGHT_COLOR],
  ])("on a %s OS, the %s setting styles dark: classes", async (os, preference, expected) => {
    await emulateOsColorScheme(os);
    const registry = makeRegistry();
    registry.set(themePreferenceAtom, preference);
    await using screen = await render(
      <p className="text-[rgb(10,20,30)] dark:text-[rgb(200,210,220)]">Sample</p>,
    );

    expect(sampleColor(screen.getByText("Sample").element())).toBe(expected);
  });
});

describe("theme preference in the desktop app", () => {
  it("restores the previous theme when the main process cannot save the new one", async () => {
    const saved = Promise.resolve<ThemePreference>("light");
    using _bridge = new FakeDesktopBridge({
      getTheme: () => saved,
      setTheme: () => Promise.reject(new Error("The main process is not answering.")),
    });
    onTestFinished(() => toast.dismiss());
    const registry = makeRegistry();
    registry.mount(themePreferenceAtom);
    await saved;
    expect(registry.get(themePreferenceAtom)).toBe("light");

    registry.set(themePreferenceAtom, "dark");
    expect(document.documentElement.dataset.colorScheme).toBe("dark");

    const notice = page.getByText(
      "The theme could not be saved. The main process is not answering.",
    );
    await expect.element(notice).toBeVisible();
    expect(registry.get(themePreferenceAtom)).toBe("light");
    expect(document.documentElement.dataset.colorScheme).toBe("light");
  });

  it("follows the OS when the main process cannot report the saved theme", async () => {
    const saved = Promise.withResolvers<ThemePreference>();
    using _bridge = new FakeDesktopBridge({ getTheme: () => saved.promise });
    const registry = makeRegistry();
    registry.mount(themePreferenceAtom);

    saved.reject(new Error("The main process is not answering."));
    await saved.promise.catch(() => undefined);

    expect(registry.get(themePreferenceAtom)).toBe("system");
    expect(document.documentElement.dataset.colorScheme).toBeUndefined();
  });
});
