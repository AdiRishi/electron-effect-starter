/** Vite's proxy and the server's dev 404 handler must share prefixes to avoid index.html responses or redirect loops. */
export const DEV_PROXIED_PATH_PREFIXES = ["/api", "/.well-known", "/ws"] as const;

export const DESKTOP_PROD_SCHEME = "electron-effect-starter";
export const DESKTOP_DEV_SCHEME = "electron-effect-starter-dev";
export const DESKTOP_APP_HOST = "app";

export function isDevProxiedPath(pathname: string): boolean {
  return DEV_PROXIED_PATH_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}
