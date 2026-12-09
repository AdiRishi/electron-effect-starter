import {
  DESKTOP_APP_HOST,
  DESKTOP_DEV_SCHEME,
  DESKTOP_PROD_SCHEME,
} from "@starter/shared/devProxy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Mime from "effect/http/Mime";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as Electron from "electron";

import { proxyRequest } from "./FrontendServer.ts";

export function getDesktopScheme(isDevelopment: boolean): string {
  return isDevelopment ? DESKTOP_DEV_SCHEME : DESKTOP_PROD_SCHEME;
}

export function getDesktopOrigin(isDevelopment: boolean): string {
  return `${getDesktopScheme(isDevelopment)}://${DESKTOP_APP_HOST}`;
}

export function getDesktopUrl(isDevelopment: boolean): string {
  return `${getDesktopOrigin(isDevelopment)}/`;
}

export class ElectronProtocolRegistrationError extends Schema.TaggedError<
  ElectronProtocolRegistrationError,
  { readonly brand: unique symbol }
>()("ElectronProtocolRegistrationError", {
  scheme: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to register Electron protocol scheme "${this.scheme}".`;
  }
}

export type DesktopProtocolRegistrationInput =
  | { readonly scheme: string; readonly assetDirectory: string }
  | { readonly scheme: string; readonly targetOrigin: URL };

export class ElectronProtocol extends Context.Service<
  ElectronProtocol,
  {
    readonly registerDesktopProtocol: (
      input: DesktopProtocolRegistrationInput,
    ) => Effect.Effect<void, ElectronProtocolRegistrationError, Scope.Scope>;
  }
>()("@starter/desktop/electron/ElectronProtocol") {}

export function makeDesktopContentSecurityPolicy(input: {
  readonly scheme: string;
  readonly isDevelopment: boolean;
}): string {
  const { scheme } = input;
  return [
    "default-src 'self'",
    // Vite injects an inline React Refresh preamble in development.
    input.isDevelopment ? "script-src 'self' 'unsafe-inline'" : "script-src 'self'",
    // The renderer talks to the local backend over loopback HTTP and WebSocket.
    "connect-src 'self' blob: http: https: ws: wss:",
    `img-src 'self' ${scheme}: blob: data: http: https:`,
    `media-src 'self' ${scheme}: blob: http: https:`,
    // @ui-sdk/core inserts <style> elements unless the page declares a csp-nonce meta tag.
    "style-src 'self' 'unsafe-inline'",
    `font-src 'self' ${scheme}: data:`,
    "worker-src 'self' blob:",
    "object-src 'none'",
    "form-action 'self'",
  ].join("; ");
}

function withContentSecurityPolicy(response: Response, policy: string): Response {
  const headers = new Headers(response.headers);
  headers.set("Content-Security-Policy", policy);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// Must run synchronously before Electron emits ready.
const registerDesktopSchemePrivileges = Effect.sync(() => {
  Electron.protocol.registerSchemesAsPrivileged([
    {
      scheme: DESKTOP_PROD_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
        // Custom schemes must opt into V8 caching; dev URLs serve changing code.
        codeCache: true,
      },
    },
    {
      scheme: DESKTOP_DEV_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
      },
    },
  ]);
}).pipe(Effect.withSpan("desktop.electron.protocol.registerSchemePrivileges"));

export const layerSchemePrivileges = Layer.effectDiscard(registerDesktopSchemePrivileges);

function isDocumentRequest(request: Request) {
  const destination = request.headers.get("sec-fetch-dest");
  return destination === null
    ? request.headers.get("accept")?.includes("text/html") === true
    : destination === "document";
}

export const serveDesktopAsset = Effect.fn("desktop.protocol.serveAsset")(function* (
  request: Request,
  assetDirectory: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const url = new URL(request.url);
  if (url.host !== DESKTOP_APP_HOST) return new Response(null, { status: 404 });
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405 });
  }
  const pathname = Option.getOrNull(Option.liftThrowable(decodeURIComponent)(url.pathname));
  if (pathname === null || pathname.includes("\0")) return new Response(null, { status: 400 });
  const root = path.resolve(assetDirectory);
  const assetPath = path.resolve(root, `.${pathname}`);
  if (assetPath !== root && !assetPath.startsWith(root + path.sep)) {
    return new Response(null, { status: 404 });
  }
  // Only app routes fall back to index.html; bundled chunks skip stat and rely on readFile.
  const mayFallbackToIndex = path.extname(assetPath) === "" || isDocumentRequest(request);
  let filePath = assetPath;
  if (mayFallbackToIndex) {
    const stat = yield* fileSystem.stat(assetPath).pipe(Effect.orElseSucceed(() => null));
    if (stat?.type !== "File") filePath = path.join(root, "index.html");
  }
  const contents = yield* fileSystem.readFile(filePath).pipe(Effect.orElseSucceed(() => null));
  if (contents === null) return new Response(null, { status: 404 });
  // Slice the exact view instead of copying, without exposing the rest of a pooled Buffer slab.
  const body =
    contents.buffer instanceof ArrayBuffer
      ? new Uint8Array(contents.buffer, contents.byteOffset, contents.byteLength)
      : new Uint8Array(contents);
  return new Response(request.method === "HEAD" ? null : body, {
    headers: {
      "content-type": Option.getOrElse(Mime.getType(filePath), () => "application/octet-stream"),
    },
  });
});

const make = Effect.gen(function* () {
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const runPromise = Effect.runPromiseWith(context);

  const registerDesktopProtocol = Effect.fn("desktop.electron.protocol.registerDesktopProtocol")(
    function* (input: DesktopProtocolRegistrationInput) {
      const contentSecurityPolicy = makeDesktopContentSecurityPolicy({
        scheme: input.scheme,
        isDevelopment: "targetOrigin" in input,
      });
      const handle = (request: Request) =>
        "assetDirectory" in input
          ? serveDesktopAsset(request, input.assetDirectory).pipe(
              Effect.tap((response) =>
                Effect.sync(() =>
                  response.headers.set("Content-Security-Policy", contentSecurityPolicy),
                ),
              ),
            )
          : proxyRequest(request, input.targetOrigin, DESKTOP_APP_HOST).pipe(
              Effect.map((response) => withContentSecurityPolicy(response, contentSecurityPolicy)),
              Effect.catchTags({
                ElectronProtocolFetchError: () =>
                  Effect.succeed(new Response(null, { status: 502 })),
              }),
            );

      yield* Effect.acquireRelease(
        Effect.try({
          try: () =>
            Electron.protocol.handle(input.scheme, (request) => runPromise(handle(request))),
          catch: (cause) => new ElectronProtocolRegistrationError({ scheme: input.scheme, cause }),
        }),
        () =>
          Effect.sync(() => {
            try {
              Electron.protocol.unhandle(input.scheme);
            } catch {}
          }),
      );
    },
  );

  return ElectronProtocol.of({ registerDesktopProtocol });
});

export const layer = Layer.effect(ElectronProtocol, make);
