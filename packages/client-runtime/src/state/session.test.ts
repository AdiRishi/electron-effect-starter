import { AUTH_HTTP_PATHS, AuthRevokePairingLinkInput } from "@starter/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { PrimaryEnvironmentAuth } from "../platform/capabilities.ts";
import { TARGET } from "../testing/fixtures.ts";
import { revokePairingLink } from "./session.ts";

const decodeRevokeInput = Schema.decodeUnknownEffect(
  Schema.fromJsonString(AuthRevokePairingLinkInput),
);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** Revokes each unspent link once for the `owner` token; refuses other tokens the scope. */
const makeServer = (unspentLinkIds: ReadonlyArray<string>) => {
  const unspent = new Set(unspentLinkIds);
  return HttpClient.make((request, url) =>
    Effect.gen(function* () {
      if (url.pathname !== AUTH_HTTP_PATHS.revokePairingLink) {
        return HttpClientResponse.fromWeb(request, json({}, 404));
      }
      if (request.headers["authorization"] !== "Bearer owner") {
        return HttpClientResponse.fromWeb(
          request,
          json(
            {
              _tag: "EnvironmentScopeRequiredError",
              code: "insufficient_scope",
              requiredScope: "auth:manage",
              traceId: "trace-1",
            },
            403,
          ),
        );
      }
      const body = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array();
      const { id } = yield* decodeRevokeInput(new TextDecoder().decode(body)).pipe(Effect.orDie);
      return HttpClientResponse.fromWeb(request, json({ revoked: unspent.delete(id) }));
    }),
  );
};

const revokeAs = (token: string, id: string, server: HttpClient.HttpClient) =>
  revokePairingLink(TARGET.httpBaseUrl, id).pipe(
    Effect.provideService(PrimaryEnvironmentAuth, {
      bearerToken: Effect.succeedSome(Redacted.make(token)),
      refreshBearerToken: Effect.succeedNone,
    }),
    Effect.provideService(HttpClient.HttpClient, server),
  );

describe("revokePairingLink", () => {
  it.effect("reports whether the server revoked an unspent link", () =>
    Effect.gen(function* () {
      const server = makeServer(["link-1"]);

      const first = yield* revokeAs("owner", "link-1", server);
      const second = yield* revokeAs("owner", "link-1", server);

      expect([first, second]).toEqual([{ revoked: true }, { revoked: false }]);
    }),
  );

  it.effect("fails with the scope the server requires", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(revokeAs("reader", "link-1", makeServer(["link-1"])));

      expect(error._tag).toBe("EnvironmentScopeRequiredError");
      expect(error._tag === "EnvironmentScopeRequiredError" && error.requiredScope).toBe(
        "auth:manage",
      );
    }),
  );
});
