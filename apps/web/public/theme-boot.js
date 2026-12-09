// Applies a browser's saved theme before the first paint. The module entry is deferred, and the
// production Content-Security-Policy refuses inline scripts, so this file loads by itself.
// src/theme/theme.ts owns the storage key and the attribute; its browser test runs this file.
(() => {
  if (window.desktopBridge !== undefined) return;
  try {
    const preference = localStorage.getItem("starter:theme");
    if (preference === "light" || preference === "dark") {
      document.documentElement.dataset.colorScheme = preference;
    }
  } catch {
    // Private windows can refuse storage; the page then follows the OS.
  }
})();
