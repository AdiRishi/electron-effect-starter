import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DESKTOP_READINESS_CHALLENGE_PARAM,
  DESKTOP_READINESS_PROOF_PATH,
  isValidDesktopReadinessProof,
} from "@starter/shared/desktopReadinessProof";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "./config.ts";
import * as ServerHttp from "./http.ts";

const HASHED_ASSET = "assets/app-Ab12Cd34.js";
const UNLISTED_ASSET = "assets/custom-Ef56Gh78.js";
const READINESS_SECRET = "launch-secret";

const writeStaticDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const staticDir = yield* fs.makeTempDirectoryScoped({ prefix: "starter-static-" });
  yield* fs.makeDirectory(path.join(staticDir, "assets"));
  yield* fs.makeDirectory(path.join(staticDir, ".vite"));
  yield* fs.writeFileString(path.join(staticDir, "index.html"), "<!doctype html><p>app</p>");
  yield* fs.writeFileString(path.join(staticDir, HASHED_ASSET), "console.log(1)");
  yield* fs.writeFileString(path.join(staticDir, UNLISTED_ASSET), "console.log(2)");
  yield* fs.writeFileString(
    path.join(staticDir, ".vite", "manifest.json"),
    JSON.stringify({ "index.html": { file: HASHED_ASSET } }),
  );
  return staticDir;
}).pipe(Effect.provide(NodeServices.layer));

const layerServer = (overrides: Partial<ServerConfig.ServerConfigShape>) =>
  HttpRouter.serve(
    Layer.mergeAll(ServerHttp.layerDesktopReadinessProofRoute, ServerHttp.layerStaticAndDevRoute),
    { disableLogger: true, disableListenLog: true },
  ).pipe(
    Layer.provideMerge(NodeHttpServer.layerTest),
    Layer.provide(ServerConfig.layerTest(overrides)),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const withStaticServer = <A, E>(test: Effect.Effect<A, E, HttpClient.HttpClient>) =>
  Effect.gen(function* () {
    const staticDir = yield* writeStaticDir;
    return yield* test.pipe(Effect.provide(layerServer({ staticDir })));
  }).pipe(Effect.scoped);

it.live("serves index.html with anti-framing headers for client-side routes", () =>
  withStaticServer(
    Effect.gen(function* () {
      const response = yield* HttpClient.get("/notes/42");

      assert.strictEqual(response.status, 200);
      assert.include(yield* response.text, "<p>app</p>");
      assert.strictEqual(response.headers["x-frame-options"], "DENY");
      assert.strictEqual(response.headers["cache-control"], "no-cache");
    }),
  ),
);

it.live("caches only build-manifest assets as immutable", () =>
  withStaticServer(
    Effect.gen(function* () {
      const listed = yield* HttpClient.get(`/${HASHED_ASSET}`);
      const unlisted = yield* HttpClient.get(`/${UNLISTED_ASSET}`);

      assert.strictEqual(listed.headers["cache-control"], "public, max-age=31536000, immutable");
      assert.strictEqual(unlisted.headers["cache-control"], "no-cache");
    }),
  ),
);

it.live("answers a repeated asset request with 304 when its ETag matches", () =>
  withStaticServer(
    Effect.gen(function* () {
      const first = yield* HttpClient.get(`/${UNLISTED_ASSET}`);
      const etag = first.headers["etag"] ?? "";
      const second = yield* HttpClient.execute(
        HttpClientRequest.get(`/${UNLISTED_ASSET}`).pipe(
          HttpClientRequest.setHeader("if-none-match", etag),
        ),
      );

      assert.isNotEmpty(etag);
      assert.strictEqual(second.status, 304);
    }),
  ),
);

it.live("proves the launch's readiness secret to the desktop app", () =>
  Effect.gen(function* () {
    const challenge = "c7e1";
    const response = yield* HttpClient.get(
      `${DESKTOP_READINESS_PROOF_PATH}?${DESKTOP_READINESS_CHALLENGE_PARAM}=${challenge}`,
    );

    assert.strictEqual(response.status, 200);
    assert.isTrue(
      yield* isValidDesktopReadinessProof(READINESS_SECRET, challenge, yield* response.text),
    );
  }).pipe(
    Effect.provide(
      Layer.merge(layerServer({ desktopReadinessSecret: READINESS_SECRET }), NodeCrypto.layer),
    ),
  ),
);

it.live("does not answer readiness challenges without a launch secret", () =>
  Effect.gen(function* () {
    const response = yield* HttpClient.get(
      `${DESKTOP_READINESS_PROOF_PATH}?${DESKTOP_READINESS_CHALLENGE_PARAM}=c7e1`,
    );

    assert.strictEqual(response.status, 404);
  }).pipe(Effect.provide(layerServer({}))),
);

it.live("refuses static paths that climb out of the static directory", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "starter-traversal-" });
    const staticDir = path.join(root, "public");
    yield* fs.makeDirectory(staticDir);
    yield* fs.writeFileString(path.join(staticDir, "index.html"), "<!doctype html><p>app</p>");
    yield* fs.writeFileString(path.join(root, "secret.txt"), "outside the static root");

    const responses = yield* Effect.forEach(
      ["/..%2fsecret.txt", "/%2e%2e/secret.txt", "/assets/..%5c..%5csecret.txt"],
      (target) =>
        HttpClient.get(target).pipe(
          Effect.flatMap((response) =>
            Effect.map(response.text, (body) => ({ status: response.status, body })),
          ),
        ),
    ).pipe(Effect.provide(layerServer({ staticDir })));

    assert.strictEqual(responses[0]?.status, 400);
    assert.isTrue(responses.every(({ body }) => !body.includes("outside the static root")));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
