import { ENVIRONMENT_DESCRIPTOR_PATH, AUTH_HTTP_PATHS } from "@starter/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import { PrimaryEnvironmentAuth } from "../platform/capabilities.ts";
import { SERVER_CONFIG, TARGET } from "../testing/fixtures.ts";
import * as ConnectionResolver from "./resolver.ts";

type Reply = Response | "unreachable" | "silent";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const descriptor = (overrides: Record<string, unknown> = {}) =>
  json({ ...SERVER_CONFIG.environment, ...overrides });

const ticket = (value: string) => json({ ticket: value, expiresAt: "2026-12-09T00:01:00.000Z" });

const authInvalid = () =>
  json(
    {
      _tag: "EnvironmentAuthInvalidError",
      code: "auth_invalid",
      reason: "invalid_credential",
      traceId: "trace-1",
    },
    401,
  );

/** Serves the descriptor and a ticket for any listed bearer token. */
const makeServer = (options: {
  readonly descriptor?: () => Reply;
  readonly acceptedTokens?: ReadonlyArray<string>;
}) => {
  const ticketRequests: Array<string | undefined> = [];
  const client = HttpClient.make((request, url) => {
    const reply = (): Reply => {
      if (url.pathname === ENVIRONMENT_DESCRIPTOR_PATH) {
        return options.descriptor?.() ?? descriptor();
      }
      if (url.pathname === AUTH_HTTP_PATHS.wsTicket) {
        const authorization = request.headers["authorization"];
        ticketRequests.push(authorization);
        const accepted = (options.acceptedTokens ?? []).map((token) => `Bearer ${token}`);
        return authorization !== undefined && accepted.includes(authorization)
          ? ticket(`ticket-for-${authorization.slice("Bearer ".length)}`)
          : authInvalid();
      }
      return json({}, 404);
    };
    const next = reply();
    if (next === "silent") return Effect.never;
    if (next === "unreachable") {
      return Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request }),
        }),
      );
    }
    return Effect.succeed(HttpClientResponse.fromWeb(request, next));
  });
  return { client, ticketRequests };
};

const makeAuth = (tokens: { readonly current: string; readonly refreshed: string | null }) => {
  let refreshes = 0;
  return {
    refreshes: () => refreshes,
    auth: {
      bearerToken: Effect.succeedSome(Redacted.make(tokens.current)),
      refreshBearerToken: Effect.sync(() => {
        refreshes += 1;
        return Option.fromNullOr(tokens.refreshed).pipe(Option.map(Redacted.make));
      }),
    },
  };
};

const prepareWith = Effect.fn("TestConnectionResolver.prepare")(function* (
  server: ReturnType<typeof makeServer>,
  auth?: ReturnType<typeof makeAuth>["auth"],
) {
  const resolver = yield* ConnectionResolver.ConnectionResolver.pipe(
    Effect.provide(
      ConnectionResolver.layer.pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, server.client)),
      ),
    ),
  );
  const prepare = resolver.prepare(TARGET);
  return yield* auth === undefined
    ? prepare
    : prepare.pipe(Effect.provideService(PrimaryEnvironmentAuth, auth));
});

describe("ConnectionResolver", () => {
  it.effect("refreshes a rejected bearer token once and mints the ticket with the new one", () =>
    Effect.gen(function* () {
      const server = makeServer({ acceptedTokens: ["fresh"] });
      const { auth, refreshes } = makeAuth({ current: "expired", refreshed: "fresh" });

      const prepared = yield* prepareWith(server, auth);

      expect(refreshes()).toBe(1);
      expect(server.ticketRequests).toEqual(["Bearer expired", "Bearer fresh"]);
      expect(Option.map(Option.fromNullOr(prepared.bearerToken), Redacted.value)).toEqual(
        Option.some("fresh"),
      );
      const socketUrl = new URL(prepared.socketUrl);
      expect(socketUrl.pathname).toBe("/ws");
      expect(socketUrl.searchParams.get("wsTicket")).toBe("ticket-for-fresh");
    }),
  );

  it.effect("blocks on authentication when the refreshed token is rejected too", () =>
    Effect.gen(function* () {
      const server = makeServer({ acceptedTokens: [] });
      const { auth, refreshes } = makeAuth({ current: "expired", refreshed: "also-expired" });

      const error = yield* Effect.flip(prepareWith(server, auth));

      expect(error).toMatchObject({ _tag: "ConnectionBlockedError", reason: "authentication" });
      expect(refreshes()).toBe(1);
      expect(server.ticketRequests).toHaveLength(2);
    }),
  );

  it.effect(
    "blocks a server on another protocol version as unsupported before minting a ticket",
    () =>
      Effect.gen(function* () {
        const server = makeServer({ descriptor: () => descriptor({ protocolVersion: 2 }) });

        const error = yield* Effect.flip(prepareWith(server));

        expect(error).toMatchObject({ _tag: "ConnectionBlockedError", reason: "unsupported" });
        expect(server.ticketRequests).toHaveLength(0);
      }),
  );

  it.effect("blocks a server that is a different environment", () =>
    Effect.gen(function* () {
      const server = makeServer({
        descriptor: () => descriptor({ environmentId: "environment-2" }),
      });

      const error = yield* Effect.flip(prepareWith(server));

      expect(error).toMatchObject({ _tag: "ConnectionBlockedError", reason: "configuration" });
      expect(server.ticketRequests).toHaveLength(0);
    }),
  );

  it.effect.each([
    {
      name: "status 426",
      reply: () => json({}, 426),
      tag: "ConnectionBlockedError",
      reason: "unsupported",
    },
    {
      name: "status 403",
      reply: () => json({}, 403),
      tag: "ConnectionBlockedError",
      reason: "authentication",
    },
    {
      name: "status 503",
      reply: () => json({}, 503),
      tag: "ConnectionTransientError",
      reason: "remote-unavailable",
    },
    {
      name: "an unreadable body",
      reply: () => json({ label: 1 }),
      tag: "ConnectionTransientError",
      reason: "endpoint-unavailable",
    },
    {
      name: "a transport error",
      reply: () => "unreachable" as const,
      tag: "ConnectionTransientError",
      reason: "network",
    },
    {
      name: "no answer",
      reply: () => "silent" as const,
      tag: "ConnectionTransientError",
      reason: "timeout",
    },
  ])("maps $name from the descriptor to $tag ($reason)", ({ reply, tag, reason }) =>
    Effect.gen(function* () {
      const server = makeServer({ descriptor: reply });

      const failure = yield* Effect.forkChild(Effect.flip(prepareWith(server)));
      yield* TestClock.adjust("10 seconds");

      expect(yield* Fiber.join(failure)).toMatchObject({ _tag: tag, reason });
    }),
  );
});
