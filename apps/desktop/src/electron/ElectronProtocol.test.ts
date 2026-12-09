import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { beforeEach, vi } from "vitest";

const { handleMock, netFetchMock, unhandleMock } = vi.hoisted(() => ({
  handleMock: vi.fn(),
  netFetchMock: vi.fn(),
  unhandleMock: vi.fn(),
}));

vi.mock("electron", () => ({
  net: { fetch: netFetchMock },
  protocol: { handle: handleMock, unhandle: unhandleMock },
}));

import * as ElectronProtocol from "./ElectronProtocol.ts";

const layerProtocol = ElectronProtocol.layer.pipe(Layer.provide(NodeServices.layer));

const SECRET = "outside the asset directory";

const makeAssets = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "starter-protocol-" });
  const assetDirectory = path.join(root, "client");
  const secretPath = path.join(root, "secret.txt");
  yield* fs.makeDirectory(path.join(assetDirectory, "assets"), { recursive: true });
  yield* fs.writeFileString(path.join(assetDirectory, "index.html"), "<!doctype html>app");
  yield* fs.writeFileString(path.join(assetDirectory, "assets", "main.js"), "console.log(1)");
  yield* fs.writeFileString(secretPath, SECRET);
  return { assetDirectory, secretPath };
});

const fetchAsset = (assetDirectory: string, pathname: string) =>
  ElectronProtocol.serveDesktopAsset(
    new Request(`${ElectronProtocol.getDesktopOrigin(false)}${pathname}`),
    assetDirectory,
  ).pipe(
    Effect.flatMap((response) =>
      Effect.promise(() => response.text()).pipe(
        Effect.map((body) => ({ status: response.status, body })),
      ),
    ),
  );

const directives = (policy: string) =>
  new Map(
    policy.split(";").map((directive) => {
      const [name = "", ...sources] = directive.trim().split(/\s+/);
      return [name, sources] as const;
    }),
  );

describe("ElectronProtocol", () => {
  beforeEach(() => {
    handleMock.mockReset();
    netFetchMock.mockReset();
    unhandleMock.mockReset();
  });

  it.effect("serves bundled assets and falls back to index.html for app routes", () =>
    Effect.gen(function* () {
      const { assetDirectory } = yield* makeAssets;

      assert.deepStrictEqual(yield* fetchAsset(assetDirectory, "/assets/main.js"), {
        status: 200,
        body: "console.log(1)",
      });
      assert.deepStrictEqual(yield* fetchAsset(assetDirectory, "/notes/42"), {
        status: 200,
        body: "<!doctype html>app",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("never serves a file outside the asset directory", () =>
    Effect.gen(function* () {
      const { assetDirectory, secretPath } = yield* makeAssets;
      const attempts = [
        "/../secret.txt",
        "/..%2Fsecret.txt",
        "/%2E%2E%2Fsecret.txt",
        "/assets/..%2F..%2Fsecret.txt",
        "/..%5Csecret.txt",
        `/${encodeURIComponent(secretPath)}`,
        `/%2F${encodeURIComponent(secretPath.slice(1))}`,
      ];

      for (const pathname of attempts) {
        const { status, body } = yield* fetchAsset(assetDirectory, pathname);
        assert.notStrictEqual(body, SECRET, pathname);
        assert.strictEqual(status, 404, pathname);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("allows inline scripts only for the development server", () => {
    const production = directives(
      ElectronProtocol.makeDesktopContentSecurityPolicy({
        scheme: ElectronProtocol.getDesktopScheme(false),
        isDevelopment: false,
      }),
    );
    const development = directives(
      ElectronProtocol.makeDesktopContentSecurityPolicy({
        scheme: ElectronProtocol.getDesktopScheme(true),
        isDevelopment: true,
      }),
    );

    assert.deepStrictEqual(production.get("script-src"), ["'self'"]);
    assert.deepStrictEqual(development.get("script-src"), ["'self'", "'unsafe-inline'"]);
    assert.deepStrictEqual(production.get("object-src"), ["'none'"]);
  });

  it.effect("proxies the stable renderer origin to the current app server", () =>
    Effect.gen(function* () {
      let handler: ((request: Request) => Promise<Response>) | undefined;
      handleMock.mockImplementation((_scheme, nextHandler) => {
        handler = nextHandler;
      });
      netFetchMock.mockResolvedValue(new Response("ok"));

      yield* Effect.scoped(
        Effect.gen(function* () {
          const protocol = yield* ElectronProtocol.ElectronProtocol;
          yield* protocol.registerDesktopProtocol({
            scheme: "electron-effect-starter-dev",
            targetOrigin: new URL("http://127.0.0.1:3773/"),
          });
          assert.isDefined(handler);

          const response = yield* Effect.promise(() =>
            handler!(
              new Request("electron-effect-starter-dev://app/api/health?verbose=1", {
                headers: {
                  accept: "application/json",
                  origin: "electron-effect-starter-dev://app",
                  referer: "electron-effect-starter-dev://app/",
                  "sec-fetch-site": "same-origin",
                },
              }),
            ),
          );
          assert.equal(yield* Effect.promise(() => response.text()), "ok");
          assert.include(
            response.headers.get("content-security-policy") ?? "",
            "script-src 'self' 'unsafe-inline'",
          );
          assert.include(
            response.headers.get("content-security-policy") ?? "",
            "connect-src 'self' blob: http: https: ws: wss:",
          );
          assert.include(
            response.headers.get("content-security-policy") ?? "",
            "img-src 'self' electron-effect-starter-dev: blob: data: http: https:",
          );
          assert.include(
            response.headers.get("content-security-policy") ?? "",
            "font-src 'self' electron-effect-starter-dev: data:",
          );
        }),
      );

      assert.deepEqual(
        handleMock.mock.calls.map((call) => call[0]),
        ["electron-effect-starter-dev"],
      );
      assert.equal(netFetchMock.mock.calls[0]?.[0], "http://127.0.0.1:3773/api/health?verbose=1");
      const forwardedHeaders = new Headers(netFetchMock.mock.calls[0]?.[1]?.headers);
      assert.equal(forwardedHeaders.get("accept"), "application/json");
      assert.isNull(forwardedHeaders.get("origin"));
      assert.isNull(forwardedHeaders.get("referer"));
      assert.isNull(forwardedHeaders.get("sec-fetch-site"));
      assert.deepEqual(unhandleMock.mock.calls, [["electron-effect-starter-dev"]]);
    }).pipe(Effect.provide(layerProtocol)),
  );
});
