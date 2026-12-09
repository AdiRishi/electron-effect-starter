import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopBackendConfiguration from "./DesktopBackendConfiguration.ts";
import * as DesktopBackendManager from "./DesktopBackendManager.ts";
import * as DesktopLocalEnvironmentAuth from "./DesktopLocalEnvironmentAuth.ts";

const config: DesktopBackendManager.DesktopBackendStartConfig = {
  executablePath: "/electron",
  entryPath: "/server/bin.mjs",
  cwd: "/server",
  args: ["/server/bin.mjs", "--bootstrap-fd", "3"],
  env: {},
  httpBaseUrl: new URL("http://127.0.0.1:3773"),
  bootstrap: {
    port: 3773,
    host: "127.0.0.1",
    desktopBootstrapSecret: "desktop-secret",
    desktopReadinessSecret: "readiness-secret",
    stateDir: "/home/user/.electron-effect-starter/userdata",
  },
  readinessProbe: Effect.succeed({
    path: "/.well-known/starter/desktop-readiness?challenge=abc",
    accept: () => Effect.succeed(true),
  }),
};

const tokenResponse = (request: HttpClientRequest.HttpClientRequest) =>
  HttpClientResponse.fromWeb(
    request,
    Response.json({
      authenticated: true,
      sessionId: "desktop-session",
      role: "owner",
      scopes: ["app:read", "app:write"],
      expiresAt: "2030-01-01T00:00:00.000Z",
      sessionMethod: "bearer-session-token",
      sessionToken: "desktop-bearer-token",
    }),
  );

const layerEnvironment = DesktopEnvironment.layer({
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/home/user",
  platform: "linux",
  appVersion: "1.2.3",
  appPath: "/repo",
  isPackaged: true,
  resourcesPath: "/opt/starter/resources",
  electronVersion: "45.0.0",
}).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({}))));

const makeAuth = (input: {
  readonly httpClient: HttpClient.HttpClient;
  readonly waitForReady?: DesktopBackendManager.DesktopBackendInstance["waitForReady"];
}) =>
  DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth.pipe(
    Effect.provide(
      DesktopLocalEnvironmentAuth.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(DesktopBackendManager.DesktopBackendManager, {
              waitForReady: input.waitForReady ?? (() => Effect.succeed(config)),
            }),
            Layer.mock(DesktopBackendConfiguration.DesktopBackendConfiguration, {
              currentBootstrapToken: Effect.succeed("desktop-bootstrap-token"),
            }),
            layerEnvironment,
            Layer.succeed(HttpClient.HttpClient, input.httpClient),
          ),
        ),
      ),
    ),
  );

const makeExchange = (failures: number, failure: () => Response) =>
  Effect.gen(function* () {
    const requestCount = yield* Ref.make(0);
    const auth = yield* makeAuth({
      httpClient: HttpClient.make((request) =>
        Ref.updateAndGet(requestCount, (count) => count + 1).pipe(
          Effect.map((count) =>
            count <= failures
              ? HttpClientResponse.fromWeb(request, failure())
              : tokenResponse(request),
          ),
        ),
      ),
    });
    return { auth, requestCount };
  });

describe("DesktopLocalEnvironmentAuth", () => {
  it.effect("does not retry the exchange while the backend is not ready", () =>
    Effect.gen(function* () {
      const stopped = yield* Ref.make(false);
      const readyAgain = yield* Deferred.make<void>();
      const requestCount = yield* Ref.make(0);
      const auth = yield* makeAuth({
        httpClient: HttpClient.make((request) =>
          Ref.updateAndGet(requestCount, (count) => count + 1).pipe(
            Effect.tap(() => Ref.set(stopped, true)),
            Effect.map((count) =>
              count === 1
                ? HttpClientResponse.fromWeb(request, new Response(null, { status: 503 }))
                : tokenResponse(request),
            ),
          ),
        ),
        waitForReady: () =>
          Ref.get(stopped).pipe(
            Effect.flatMap((isStopped) => (isStopped ? Deferred.await(readyAgain) : Effect.void)),
            Effect.as(config),
          ),
      });

      const fiber = yield* Effect.forkChild(auth.getBearerSession());
      yield* TestClock.adjust(Duration.seconds(5));
      assert.strictEqual(yield* Ref.get(requestCount), 1);

      yield* Ref.set(stopped, false);
      yield* Deferred.succeed(readyAgain, undefined);
      assert.strictEqual((yield* Fiber.join(fiber)).sessionToken, "desktop-bearer-token");
      assert.strictEqual(yield* Ref.get(requestCount), 2);
    }),
  );

  it.effect("does not retry a rejected bootstrap credential", () =>
    Effect.gen(function* () {
      const { auth, requestCount } = yield* makeExchange(1, () =>
        Response.json(
          {
            _tag: "EnvironmentAuthInvalidError",
            code: "auth_invalid",
            reason: "invalid_credential",
            traceId: "trace-1",
          },
          { status: 401 },
        ),
      );

      const fiber = yield* auth.getBearerSession().pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust(Duration.seconds(1));
      const error = yield* Fiber.join(fiber);

      assert.strictEqual(error._tag, "DesktopLocalEnvironmentAuthSessionBootstrapError");
      assert.strictEqual(yield* Ref.get(requestCount), 1);
    }),
  );

  it.effect("waits through a backend that stalls for 30 seconds after it is ready", () =>
    Effect.gen(function* () {
      const requestCount = yield* Ref.make(0);
      const auth = yield* makeAuth({
        httpClient: HttpClient.make((request) =>
          Effect.gen(function* () {
            yield* Ref.update(requestCount, (count) => count + 1);
            const now = yield* Clock.currentTimeMillis;
            return now < 30_000 ? yield* Effect.never : tokenResponse(request);
          }),
        ),
      });

      const fiber = yield* auth.getBearerSession().pipe(Effect.result, Effect.forkChild);
      yield* TestClock.adjust(Duration.seconds(45));
      const result = yield* Fiber.join(fiber);

      assert.isTrue(Result.isSuccess(result));
      assert.strictEqual(yield* Ref.get(requestCount), 4);
    }),
  );
});
