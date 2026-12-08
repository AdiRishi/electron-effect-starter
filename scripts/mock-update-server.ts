#!/usr/bin/env node
// @effect-diagnostics-next-line nodeBuiltinImport:off - NodeHttpServer.layer takes `NodeHttp.createServer`.
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

/**
 * Serves `release-mock/` for desktop builds made with `--mock-updates`, whose update feed points at
 * http://localhost:<port>. Run the app with STARTER_DESKTOP_MOCK_UPDATES=1 to check against it.
 */
const MockUpdateServerConfig = Config.all({
  port: Config.Port("STARTER_DESKTOP_MOCK_UPDATE_SERVER_PORT").pipe(Config.withDefault(3000)),
  root: Config.String("STARTER_DESKTOP_MOCK_UPDATE_SERVER_ROOT").pipe(
    Config.withDefault("../release-mock"),
  ),
});

const isOutsideRoot = (path: Path.Path, rootRealPath: string, filePath: string) => {
  const relative = path.relative(rootRealPath, filePath);
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
};

/** Resolves a request path to a regular file inside the root, following symlinks before the check. */
export const resolveServableFile = Effect.fn("mockUpdateServer.resolveServableFile")(function* (
  rootRealPath: string,
  requestUrl: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const rawPath = requestUrl.split("?", 1)[0] ?? "/";
  const decoded = yield* Effect.option(
    Effect.try({ try: () => decodeURIComponent(rawPath), catch: () => "malformed" as const }),
  );
  if (Option.isNone(decoded) || decoded.value.includes("\0")) return undefined;
  const decodedPath = decoded.value;

  const requested = path.resolve(rootRealPath, `.${path.sep}${decodedPath.replace(/^\/+/u, "")}`);
  if (isOutsideRoot(path, rootRealPath, requested)) return undefined;

  const realPath = yield* fileSystem.realPath(requested).pipe(Effect.option);
  if (Option.isNone(realPath) || isOutsideRoot(path, rootRealPath, realPath.value)) {
    return undefined;
  }
  const info = yield* fileSystem.stat(realPath.value).pipe(Effect.option);
  return Option.isSome(info) && info.value.type === "File" ? realPath.value : undefined;
});

const makeRoutes = (rootRealPath: string) =>
  HttpRouter.add(
    "GET",
    "*",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const filePath = yield* resolveServableFile(rootRealPath, request.url);
      if (filePath === undefined) {
        yield* Effect.logWarning(`[mock-update-server] 404 ${request.url}`);
        return HttpServerResponse.text("Not Found", { status: 404 });
      }
      yield* Effect.logInfo(`[mock-update-server] ${request.url}`);
      return yield* HttpServerResponse.file(filePath);
    }),
  );

const MockUpdateServerLive = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* MockUpdateServerConfig;
  const rootRealPath = yield* fileSystem.realPath(path.resolve(import.meta.dirname, config.root));
  yield* Effect.logInfo(
    `[mock-update-server] serving ${rootRealPath} on http://localhost:${config.port}`,
  );
  return HttpRouter.serve(makeRoutes(rootRealPath)).pipe(
    Layer.provide(
      NodeHttpServer.layer(NodeHttp.createServer, { host: "localhost", port: config.port }),
    ),
  );
}).pipe(Layer.unwrap);

if (import.meta.main) {
  Layer.launch(MockUpdateServerLive).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
