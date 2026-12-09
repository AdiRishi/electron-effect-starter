import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

export class ElectronProtocolFetchError extends Schema.TaggedError<
  ElectronProtocolFetchError,
  { readonly brand: unique symbol }
>()("ElectronProtocolFetchError", { cause: Schema.Defect() }) {}

const netFetch = (url: string, init: RequestInit) =>
  Effect.tryPromise({
    try: (signal) => Electron.net.fetch(url, { ...init, signal }),
    catch: (cause) => new ElectronProtocolFetchError({ cause }),
  });

// Vite can drop a connection while it restarts after a config change.
const fetchWithTransientRetry = (url: string, init: RequestInit) =>
  netFetch(url, init).pipe(
    Effect.retry({ schedule: Schedule.exponential("50 millis", 3), times: 2 }),
  );

const STRIPPED_REQUEST_HEADERS = new Set([
  "host",
  "origin",
  "referer",
  "connection",
  "content-length",
  "accept-encoding",
  "upgrade-insecure-requests",
]);

/** Forwards a desktop-scheme request to the dev server, keeping only its path and query. */
export const proxyRequest = Effect.fn("desktop.protocol.proxyRequest")(function* (
  request: Request,
  targetOrigin: URL,
  desktopHost: string,
) {
  const requestUrl = new URL(request.url);
  if (requestUrl.host !== desktopHost) {
    return new Response(null, { status: 404 });
  }

  // Assign the path so leading slashes cannot replace the configured host.
  const targetUrl = new URL(targetOrigin);
  targetUrl.pathname = requestUrl.pathname;
  targetUrl.search = requestUrl.search;

  const headers = new Headers();
  for (const [name, value] of request.headers) {
    if (!STRIPPED_REQUEST_HEADERS.has(name) && !name.startsWith("sec-fetch-")) {
      headers.set(name, value);
    }
  }
  if (request.method === "GET" || request.method === "HEAD") {
    return yield* fetchWithTransientRetry(targetUrl.href, { method: request.method, headers });
  }
  const init: RequestInit & { readonly duplex: "half" } = {
    method: request.method,
    headers,
    body: request.body,
    duplex: "half",
  };
  return yield* netFetch(targetUrl.href, init);
});
