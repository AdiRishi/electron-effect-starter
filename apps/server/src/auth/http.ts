import {
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentAuthInvalidError,
  EnvironmentHttpApi,
  EnvironmentHttpBadRequestError,
  EnvironmentHttpNotFoundError,
  EnvironmentRequestInvalidError,
  EnvironmentScopeRequiredError,
  type AuthBootstrapResult,
  type AuthScope,
  type EnvironmentAuthInvalidReason,
  type EnvironmentRequestInvalidReason,
} from "@starter/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Cookies from "effect/http/Cookies";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { requestUrl } from "../requestUrl.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import type * as SessionStore from "./SessionStore.ts";

const CREDENTIAL_RESPONSE_HEADERS = {
  "cache-control": "no-store",
  pragma: "no-cache",
} as const;

const appendCredentialResponseHeaders = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeaders(response, CREDENTIAL_RESPONSE_HEADERS)),
);

const currentTraceId = Effect.currentParentSpan.pipe(
  Effect.map((span) => span.traceId),
  Effect.orElseSucceed(() => "unavailable"),
);

export const failEnvironmentAuthInvalid = (reason: EnvironmentAuthInvalidReason) =>
  Effect.flatMap(currentTraceId, (traceId) =>
    Effect.fail(new EnvironmentAuthInvalidError({ code: "auth_invalid", reason, traceId })),
  );

const failEnvironmentInvalidRequest = (reason: EnvironmentRequestInvalidReason) =>
  Effect.flatMap(currentTraceId, (traceId) =>
    Effect.fail(new EnvironmentRequestInvalidError({ code: "invalid_request", reason, traceId })),
  );

const failEnvironmentScopeRequired = (requiredScope: AuthScope) =>
  Effect.flatMap(currentTraceId, (traceId) =>
    Effect.fail(
      new EnvironmentScopeRequiredError({ code: "insufficient_scope", requiredScope, traceId }),
    ),
  );

/**
 * The contract has no internal error type; an internal failure is a logged 500. The request
 * logger is off by default, so the log here is the only record of the failure.
 */
export const dieInternal = (
  error: EnvironmentAuth.EnvironmentAuthInternalError | SessionStore.SessionStoreError,
) =>
  Effect.logError("Environment API operation failed.", { cause: error }).pipe(
    Effect.andThen(Effect.die(error)),
  );

const requireEnvironmentScope = Effect.fn("environment.auth.requireScope")(function* (
  scope: AuthScope,
) {
  const principal = yield* EnvironmentAuthenticatedPrincipal;
  if (!principal.scopes.has(scope)) return yield* failEnvironmentScopeRequired(scope);
  return principal;
});

// Plaintext LAN servers still need the cookie; TLS arrives through a proxy that sets X-Forwarded-Proto.
const sessionCookieOptions = (request: HttpServerRequest.HttpServerRequest) => ({
  httpOnly: true,
  path: "/",
  sameSite: "lax" as const,
  secure: Option.exists(requestUrl(request), (url) => url.protocol === "https:"),
});

const appendCookie = (cookies: Cookies.Cookies) =>
  HttpEffect.appendPreResponseHandler((_request, response) =>
    Effect.succeed(HttpServerResponse.mergeCookies(response, cookies)),
  );

const setSessionCookie = (
  request: HttpServerRequest.HttpServerRequest,
  cookieName: string,
  token: string,
  expiresAt: DateTime.DateTime,
) =>
  Effect.fromResult(
    Cookies.set(Cookies.empty, cookieName, token, {
      ...sessionCookieOptions(request),
      expires: DateTime.toDate(expiresAt),
    }),
  ).pipe(Effect.orDie, Effect.flatMap(appendCookie));

const clearSessionCookie = (request: HttpServerRequest.HttpServerRequest, cookieName: string) =>
  Effect.fromResult(
    Cookies.set(Cookies.empty, cookieName, "", {
      ...sessionCookieOptions(request),
      maxAge: 0,
    }),
  ).pipe(Effect.orDie, Effect.flatMap(appendCookie));

export const layerAuthenticatedAuth = Layer.effect(
  EnvironmentAuthenticatedAuth,
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    return (httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const session = yield* auth.authenticateRequest(request).pipe(
          Effect.catchTags({
            EnvironmentAuthCredentialError: (error) => failEnvironmentAuthInvalid(error.reason),
            EnvironmentAuthInternalError: dieInternal,
          }),
        );
        return yield* httpEffect.pipe(
          Effect.provideService(EnvironmentAuthenticatedPrincipal, {
            sessionId: session.sessionId,
            subject: session.subject,
            role: session.role,
            method: session.method,
            scopes: new Set(session.scopes),
            expiresAt: session.expiresAt,
          }),
        );
      });
  }),
);

export const layerMetadata = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "metadata",
  Effect.fnUntraced(function* (handlers) {
    const { descriptor } = yield* ServerEnvironment.ServerEnvironment;
    return handlers.handle("descriptor", () => Effect.succeed(descriptor));
  }),
);

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "auth",
  Effect.fnUntraced(function* (handlers) {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const cookieName = auth.descriptor.sessionCookieName;

    return handlers
      .handle(
        "bootstrap",
        Effect.fn("environment.auth.bootstrap")(function* ({ payload }) {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const sessionMethod = payload.sessionMethod ?? "browser-session-cookie";
          const issued = yield* auth
            .exchangeBootstrapCredential({
              credential: payload.credential,
              sessionMethod,
              request,
              ...(payload.clientLabel === undefined ? {} : { clientLabel: payload.clientLabel }),
            })
            .pipe(
              Effect.catchTags({
                EnvironmentAuthCredentialError: (error) => failEnvironmentAuthInvalid(error.reason),
                EnvironmentAuthInternalError: dieInternal,
              }),
            );
          yield* appendCredentialResponseHeaders;
          const result = {
            authenticated: true as const,
            sessionId: issued.sessionId,
            role: issued.role,
            scopes: issued.scopes,
            expiresAt: issued.expiresAt,
          };
          if (sessionMethod === "bearer-session-token") {
            return {
              ...result,
              sessionMethod,
              sessionToken: Redacted.make(issued.token),
            } satisfies AuthBootstrapResult;
          }
          yield* setSessionCookie(request, cookieName, issued.token, issued.expiresAt);
          return { ...result, sessionMethod } satisfies AuthBootstrapResult;
        }),
      )
      .handle(
        "session",
        Effect.fn("environment.auth.session")(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          return yield* auth
            .getSessionState(request)
            .pipe(Effect.catchTags({ EnvironmentAuthInternalError: dieInternal }));
        }),
      )
      .handle(
        "wsTicket",
        Effect.fn("environment.auth.wsTicket")(function* () {
          const principal = yield* EnvironmentAuthenticatedPrincipal;
          const issued = yield* auth
            .issueWebSocketTicket(principal.sessionId)
            .pipe(Effect.catchTags({ EnvironmentAuthInternalError: dieInternal }));
          yield* appendCredentialResponseHeaders;
          return { ticket: Redacted.make(issued.ticket), expiresAt: issued.expiresAt };
        }),
      )
      .handle(
        "logout",
        Effect.fn("environment.auth.logout")(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const principal = yield* EnvironmentAuthenticatedPrincipal;
          yield* auth
            .revokeSession(principal.sessionId)
            .pipe(Effect.catchTags({ EnvironmentAuthInternalError: dieInternal }));
          if (principal.method === "browser-session-cookie") {
            yield* clearSessionCookie(request, cookieName);
          }
        }),
      )
      .handle(
        "revokeSession",
        Effect.fn("environment.auth.revokeSession")(function* ({ payload }) {
          const principal = yield* requireEnvironmentScope("auth:manage");
          if (payload.sessionId === principal.sessionId) {
            return yield* new EnvironmentHttpBadRequestError({
              message: "Sign out instead of revoking the current session.",
            });
          }
          const revoked = yield* auth
            .revokeSession(payload.sessionId)
            .pipe(Effect.catchTags({ EnvironmentAuthInternalError: dieInternal }));
          if (!revoked) {
            return yield* new EnvironmentHttpNotFoundError({
              message: "No active session has this ID.",
            });
          }
        }),
      )
      .handle(
        "createPairingLink",
        Effect.fn("environment.auth.createPairingLink")(function* ({ payload }) {
          const principal = yield* requireEnvironmentScope("auth:manage");
          if (
            payload.scopes !== undefined &&
            (payload.scopes.length === 0 || new Set(payload.scopes).size !== payload.scopes.length)
          ) {
            return yield* failEnvironmentInvalidRequest("invalid_scope");
          }
          const issued = yield* auth
            .createPairingLink({
              creatorScopes: [...principal.scopes],
              ...(payload.label === undefined ? {} : { label: payload.label }),
              ...(payload.scopes === undefined ? {} : { scopes: payload.scopes }),
            })
            .pipe(
              Effect.catchTags({
                EnvironmentAuthScopeError: (error) =>
                  failEnvironmentScopeRequired(error.requiredScope),
                EnvironmentAuthInternalError: dieInternal,
              }),
            );
          yield* appendCredentialResponseHeaders;
          return {
            id: issued.id,
            credential: Redacted.make(issued.credential),
            ...(issued.label === undefined ? {} : { label: issued.label }),
            scopes: issued.scopes,
            expiresAt: issued.expiresAt,
          };
        }),
      )
      .handle(
        "revokePairingLink",
        Effect.fn("environment.auth.revokePairingLink")(function* ({ payload }) {
          yield* requireEnvironmentScope("auth:manage");
          const revoked = yield* auth
            .revokePairingLink(payload.id)
            .pipe(Effect.catchTags({ EnvironmentAuthInternalError: dieInternal }));
          return { revoked };
        }),
      );
  }),
);
