import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { vi } from "vitest";

vi.mock("electron", () => ({}));

import * as ElectronProtocol from "./ElectronProtocol.ts";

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
});
