import { STARTER_PROTOCOL_VERSION, WS_PATH, WS_TICKET_QUERY_PARAM } from "@starter/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import { fetchEnvironmentDescriptor } from "../environment/descriptor.ts";
import { PrimaryEnvironmentAuth } from "../platform/capabilities.ts";
import {
  bearerHeaders,
  DEFAULT_ENVIRONMENT_HTTP_TIMEOUT_MS,
  environmentEndpointUrl,
  type EnvironmentHttpRequestError,
  executeEnvironmentHttpRequest,
  makeEnvironmentHttpClient,
} from "../rpc/http.ts";
import {
  type ConnectionAttemptError,
  ConnectionBlockedError,
  ConnectionTransientError,
  environmentMismatchError,
  type PreparedConnection,
  type PrimaryConnectionTarget,
} from "./model.ts";

const WS_TICKET_PATH = "/api/auth/ws-ticket";

export class ConnectionResolver extends Context.Service<
  ConnectionResolver,
  {
    readonly prepare: (
      target: PrimaryConnectionTarget,
    ) => Effect.Effect<PreparedConnection, ConnectionAttemptError>;
  }
>()("@starter/client-runtime/connection/resolver/ConnectionResolver") {}

export function mapEnvironmentHttpError(
  label: string,
  error: EnvironmentHttpRequestError,
): ConnectionAttemptError {
  switch (error._tag) {
    case "EnvironmentAuthInvalidError":
      return new ConnectionBlockedError({
        reason: "authentication",
        detail: `${label} rejected this client's credentials.`,
        traceId: error.traceId,
        httpStatus: 401,
      });
    case "EnvironmentHttpUnauthorizedError":
      return new ConnectionBlockedError({
        reason: "authentication",
        detail: error.message,
        httpStatus: 401,
      });
    case "EnvironmentScopeRequiredError":
      return new ConnectionBlockedError({
        reason: "permission",
        detail: error.message,
        traceId: error.traceId,
        httpStatus: 403,
      });
    case "EnvironmentHttpStatusError":
      if (error.status === 401 || error.status === 403) {
        return new ConnectionBlockedError({
          reason: "authentication",
          detail: `${label} rejected this client's credentials.`,
          httpStatus: error.status,
        });
      }
      if (error.status === 426) {
        return new ConnectionBlockedError({
          reason: "unsupported",
          detail: `${label} runs a version this client cannot talk to. Update the app and the server to the same release.`,
          httpStatus: error.status,
        });
      }
      return new ConnectionTransientError({
        reason: "remote-unavailable",
        detail: `${label} answered with status ${error.status}.`,
        httpStatus: error.status,
      });
    case "EnvironmentHttpTimeoutError":
      return new ConnectionTransientError({
        reason: "timeout",
        detail: `${label} did not answer within ${error.timeoutMs}ms.`,
      });
    case "EnvironmentHttpFetchError":
      return new ConnectionTransientError({
        reason: "network",
        detail: `${label} could not be reached.`,
      });
    case "EnvironmentHttpBadRequestError":
    case "EnvironmentHttpNotFoundError":
    case "EnvironmentHttpInvalidResponseError":
      return new ConnectionTransientError({
        reason: "endpoint-unavailable",
        detail: `${label} sent a response this client could not use.`,
      });
  }
}

function rpcSocketUrl(wsBaseUrl: string, ticket: Redacted.Redacted<string>): string {
  const url = new URL(wsBaseUrl);
  if (url.pathname === "" || url.pathname === "/") url.pathname = WS_PATH;
  url.searchParams.set(WS_TICKET_QUERY_PARAM, Redacted.value(ticket));
  return url.toString();
}

const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;

  const mintTicket = Effect.fnUntraced(function* (
    target: PrimaryConnectionTarget,
    bearerToken: Redacted.Redacted<string> | null,
  ) {
    const client = yield* makeEnvironmentHttpClient(target.httpBaseUrl);
    return yield* executeEnvironmentHttpRequest(
      environmentEndpointUrl(target.httpBaseUrl, WS_TICKET_PATH),
      DEFAULT_ENVIRONMENT_HTTP_TIMEOUT_MS,
      client.auth.wsTicket({ headers: bearerHeaders(bearerToken) }),
    ).pipe(
      // Desktop uses a bearer token across the custom-scheme origin, where the server sends
      // wildcard CORS; omitting cookies avoids a credentialed CORS rejection.
      Effect.provideService(FetchHttpClient.RequestInit, {
        cache: "no-store",
        credentials: bearerToken === null ? "include" : "omit",
      }),
    );
  });

  const prepare = Effect.fn("ConnectionResolver.prepare")(
    function* (target: PrimaryConnectionTarget) {
      yield* Effect.annotateCurrentSpan({ "connection.environment.id": target.environmentId });
      const auth = yield* PrimaryEnvironmentAuth;
      const mapError = (error: EnvironmentHttpRequestError) =>
        mapEnvironmentHttpError(target.label, error);

      const descriptor = yield* fetchEnvironmentDescriptor({
        httpBaseUrl: target.httpBaseUrl,
      }).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, {
          cache: "no-store",
          credentials: "omit",
        }),
        Effect.mapError(mapError),
      );
      if (descriptor.environmentId !== target.environmentId) {
        return yield* environmentMismatchError({
          expected: target.environmentId,
          actual: descriptor.environmentId,
        });
      }
      if (descriptor.protocolVersion !== STARTER_PROTOCOL_VERSION) {
        return yield* new ConnectionBlockedError({
          reason: "unsupported",
          detail: `${target.label} speaks protocol ${descriptor.protocolVersion}, and this client speaks ${STARTER_PROTOCOL_VERSION}. Update the app and the server to the same release.`,
        });
      }

      let bearerToken = Option.getOrNull(yield* auth.bearerToken);
      let issued = yield* mintTicket(target, bearerToken).pipe(
        Effect.mapError(mapError),
        Effect.result,
      );
      if (
        issued._tag === "Failure" &&
        bearerToken !== null &&
        issued.failure._tag === "ConnectionBlockedError" &&
        issued.failure.reason === "authentication"
      ) {
        const refreshed = yield* auth.refreshBearerToken;
        if (Option.isSome(refreshed)) {
          bearerToken = refreshed.value;
          issued = yield* mintTicket(target, bearerToken).pipe(
            Effect.mapError(mapError),
            Effect.result,
          );
        }
      }
      if (issued._tag === "Failure") return yield* issued.failure;

      return {
        environmentId: target.environmentId,
        label: descriptor.label,
        httpBaseUrl: target.httpBaseUrl,
        socketUrl: rpcSocketUrl(target.wsBaseUrl, issued.success.ticket),
        bearerToken,
        target,
        descriptor,
      } satisfies PreparedConnection;
    },
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );

  return ConnectionResolver.of({ prepare });
});

export const layer = Layer.effect(ConnectionResolver, make);
