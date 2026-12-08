import { DesktopThemePreference } from "@starter/contracts";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";

export type ThemePreference = DesktopThemePreference;

export const THEME_PREFERENCES = DesktopThemePreference.literals;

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
export const themePreferenceAtom = Atom.writable(
  (get): ThemePreference => {
    const bridge = window.desktopBridge;
    if (bridge === undefined) {
      const stored = readStoredPreference();
      applyThemePreference(stored);
      return stored;
    }
    void bridge.getTheme().then((preference) => {
      applyThemePreference(preference);
      get.setSelf(preference);
    });
    return "system";
  },
  (ctx, preference: ThemePreference) => {
    ctx.setSelf(preference);
    applyThemePreference(preference);
    const bridge = window.desktopBridge;
    if (bridge === undefined) storePreference(preference);
    else void bridge.setTheme(preference);
  },
).pipe(Atom.keepAlive, Atom.withLabel("web:theme-preference"));
