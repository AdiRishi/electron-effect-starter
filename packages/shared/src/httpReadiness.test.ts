import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import { waitForHttpReady } from "./httpReadiness.ts";

class NotReadyError extends Schema.TaggedError<NotReadyError, { readonly brand: unique symbol }>()(
  "NotReadyError",
  {
    requestUrl: Schema.String,
    cause: Schema.Defect(),
  },
) {}

const scriptedServer = (responses: ReadonlyArray<{ status: number; body?: string }>) => {
  const requestedUrls: Array<string> = [];
  const servedBodies: Array<string | undefined> = [];
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      const next = responses[requestedUrls.length] ?? { status: 503 };
      requestedUrls.push(url.toString());
      servedBodies.push(next.body);
      return HttpClientResponse.fromWeb(
        request,
        new Response(next.body ?? null, { status: next.status }),
      );
    }),
  );
  return { client, requestedUrls, servedBodies };
};

const makeError = (info: { readonly requestUrl: string; readonly cause: unknown }) =>
  new NotReadyError({ requestUrl: info.requestUrl, cause: info.cause });

describe("waitForHttpReady", () => {
  it.effect("waits through failed and rejected probes until the body is accepted", () =>
    Effect.gen(function* () {
      const server = scriptedServer([
        { status: 503 },
        { status: 200, body: "starting" },
        { status: 200, body: "ready" },
      ]);
      const fiber = yield* waitForHttpReady({
        baseUrl: "http://127.0.0.1:4000/ignored",
        path: "/health",
        accept: (body) => Effect.succeed(body === "ready"),
        makeError,
      }).pipe(Effect.provideService(HttpClient.HttpClient, server.client), Effect.forkChild);

      yield* TestClock.adjust("1 second");
      yield* Fiber.join(fiber);

      expect(server.servedBodies.at(-1)).toBe("ready");
      expect(server.requestedUrls.at(-1)).toBe("http://127.0.0.1:4000/health");
    }),
  );

  it.effect("fails with the caller's error once the overall timeout passes", () =>
    Effect.gen(function* () {
      const server = scriptedServer([]);
      const fiber = yield* waitForHttpReady({
        baseUrl: "http://127.0.0.1:4000",
        timeoutMs: 1_000,
        makeError,
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, server.client),
        Effect.flip,
        Effect.forkChild,
      );

      yield* TestClock.adjust("5 seconds");
      const error = yield* Fiber.join(fiber);

      expect(error).toBeInstanceOf(NotReadyError);
      expect(error.requestUrl).toBe("http://127.0.0.1:4000/");
      expect(error.cause).toMatchObject({ kind: "overall-timeout", timeoutMs: 1_000 });
    }),
  );
});
