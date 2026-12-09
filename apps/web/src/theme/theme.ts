import { DesktopThemePreference } from "@starter/contracts";
import { toast } from "@ui-sdk/react/toast";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";

import { errorMessage } from "../errorMessage.ts";

export type ThemePreference = DesktopThemePreference;

export const THEME_PREFERENCES = DesktopThemePreference.literals;

// public/theme-boot.js repeats the key and the attribute to theme the first paint; a browser test keeps them in step.
const STORAGE_KEY = "starter:theme";
const isThemePreference = Schema.is(DesktopThemePreference);

// "system" leaves the attribute off, so the stylesheet's `color-scheme: light dark` follows the OS.
function applyThemePreference(preference: ThemePreference) {
  if (preference === "system") {
    delete document.documentElement.dataset.colorScheme;
  } else {
    document.documentElement.dataset.colorScheme = preference;
  }
}

function readStoredPreference(): ThemePreference {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return isThemePreference(stored) ? stored : "system";
  } catch {
    return "system";
  }
}

function storePreference(preference: ThemePreference) {
  try {
    localStorage.setItem(STORAGE_KEY, preference);
  } catch {
    // Private windows can refuse storage; the choice still applies until reload.
  }
}

/** Electron keeps the preference in the main process, which also themes the native window. */
export const themePreferenceAtom: Atom.Writable<ThemePreference> = Atom.writable(
  (get): ThemePreference => {
    const bridge = window.desktopBridge;
    if (bridge === undefined) {
      const stored = readStoredPreference();
      applyThemePreference(stored);
      return stored;
    }
    // Until the main process answers, and if it never does, the window follows the OS.
    bridge.getTheme().then(
      (preference) => {
        applyThemePreference(preference);
        get.setSelf(preference);
      },
      () => undefined,
    );
    return "system";
  },
  (ctx, preference: ThemePreference) => {
    const previous = ctx.get(themePreferenceAtom);
    ctx.setSelf(preference);
    applyThemePreference(preference);
    const bridge = window.desktopBridge;
    if (bridge === undefined) {
      storePreference(preference);
      return;
    }
    bridge.setTheme(preference).catch((error: unknown) => {
      // A newer choice already replaced this one, so it is not rolled back.
      if (ctx.get(themePreferenceAtom) !== preference) return;
      ctx.setSelf(previous);
      applyThemePreference(previous);
      toast.error(`The theme could not be saved. ${errorMessage(error)}`);
    });
  },
).pipe(Atom.keepAlive, Atom.withLabel("web:theme-preference"));
