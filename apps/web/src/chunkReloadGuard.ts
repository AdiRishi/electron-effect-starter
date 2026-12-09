// A rebuild or redeploy can remove the lazy chunks an open page still points at, and the
// browser caches a failed dynamic import per document, so only a reload fetches the new ones.
const RELOAD_KEY = "starter:chunk-load-reloaded";

// This module ships in the entry chunk, whose hashed name changes whenever a lazy chunk's does.
const CURRENT_BUILD = import.meta.url;

/** Reloads once per build, so a chunk that is missing from the new build too cannot loop. */
export function reloadOnceForChunkLoadError(
  getStorage: () => Storage = () => window.sessionStorage,
  reload: () => void = () => window.location.reload(),
  build: string = CURRENT_BUILD,
): boolean {
  try {
    const storage = getStorage();
    if (storage.getItem(RELOAD_KEY) === build) return false;
    storage.setItem(RELOAD_KEY, build);
  } catch {
    // Without storage, nothing would stop a reload loop.
    return false;
  }
  reload();
  return true;
}

const CHUNK_LOAD_ERROR_PREFIXES = [
  "Failed to fetch dynamically imported module", // Chromium
  "error loading dynamically imported module", // Firefox
  "Importing a module script failed", // Safari
];

export function isChunkLoadError(error: unknown): boolean {
  return (
    error instanceof Error &&
    CHUNK_LOAD_ERROR_PREFIXES.some((prefix) => error.message.startsWith(prefix))
  );
}

/** Registered before the app mounts, so the first route chunk is covered too. */
export function handleChunkLoadErrors() {
  window.addEventListener("vite:preloadError", (event) => {
    // Offline, a hover preload fails too, and a reload would land on the browser's error page.
    if (!navigator.onLine) return;
    if (reloadOnceForChunkLoadError()) event.preventDefault();
  });
}
