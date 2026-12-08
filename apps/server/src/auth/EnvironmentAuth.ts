import {
  ALL_AUTH_SCOPES,
  AuthAccessStreamError,
  type AuthAccessStreamEvent,
  type AuthClientSession,
  type AuthScopes,
  type AuthSessionId,
  type AuthSessionMethod,
  type AuthSessionStatus,
  type ServerAuthDescriptor,
} from "@starter/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { DESKTOP_RENDERER_ORIGINS } from "../httpCors.ts";
import { requestUrl } from "../requestUrl.ts";
import { rpcInitialItems } from "../rpcInitialItems.ts";
import * as EnvironmentAuthPolicy from "./EnvironmentAuthPolicy.ts";
import * as PairingGrantStore from "./PairingGrantStore.ts";
import * as SessionStore from "./SessionStore.ts";
import { deriveAuthClientMetadata } from "./utils.ts";

export class EnvironmentAuthCredentialError extends Schema.TaggedError<EnvironmentAuthCredentialError>()(
  "EnvironmentAuthCredentialError",
  { reason: Schema.Literals(["missing_credential", "invalid_credential"]) },
) {
  override get message(): string {
    return `The request has no usable credential (${this.reason}).`;
  }
}

export class EnvironmentAuthInternalError extends Schema.TaggedError<EnvironmentAuthInternalError>()(
  "EnvironmentAuthInternalError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Authentication failed to ${this.operation}.`;
  }
}

/** The requested scopes exceed what the caller holds. */
export class EnvironmentAuthScopeError extends Schema.TaggedError<EnvironmentAuthScopeError>()(
  "EnvironmentAuthScopeError",
  { requiredScope: Schema.Literals(ALL_AUTH_SCOPES) },
) {
  override get message(): string {
    return `This operation needs the ${this.requiredScope} scope.`;
  }
}

export type AuthenticatedSession = SessionStore.VerifiedSession;

/** Clients that only read and write app data; owners also manage access. */
export const DEFAULT_CLIENT_SCOPES: AuthScopes = ["app:read", "app:write"];

const STARTUP_PAIRING_SUBJECT = "startup-pairing";
const PAIRING_LINK_SUBJECT = "pairing-link";
const BEARER_PREFIX = /^Bearer\s+/i;

export interface EnvironmentAuthShape {
  readonly descriptor: ServerAuthDescriptor;
  readonly authenticateRequest: (
    request: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<
    AuthenticatedSession,
    EnvironmentAuthCredentialError | EnvironmentAuthInternalError
  >;
  readonly getSessionState: (
    request: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<AuthSessionStatus, EnvironmentAuthInternalError>;
  readonly exchangeBootstrapCredential: (input: {
    readonly credential: string;
    readonly sessionMethod: AuthSessionMethod;
    readonly request: HttpServerRequest.HttpServerRequest;
  }) => Effect.Effect<
    SessionStore.IssuedSession,
    EnvironmentAuthCredentialError | EnvironmentAuthInternalError
  >;
  readonly issueWebSocketTicket: (
    sessionId: AuthSessionId,
  ) => Effect.Effect<
    { readonly ticket: string; readonly expiresAt: SessionStore.IssuedSession["expiresAt"] },
    EnvironmentAuthInternalError
  >;
  /** Accepts a `wsTicket` query parameter, or the request's own cookie or bearer credential. */
  readonly authenticateWebSocketUpgrade: (
    request: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<
    AuthenticatedSession,
    EnvironmentAuthCredentialError | EnvironmentAuthInternalError
  >;
  readonly createPairingLink: (input: {
    readonly creatorScopes: AuthScopes;
    readonly label?: string;
    readonly scopes?: AuthScopes;
  }) => Effect.Effect<
    PairingGrantStore.IssuedPairingCredential,
    EnvironmentAuthScopeError | EnvironmentAuthInternalError
  >;
  /** A one-time owner link to the `/pair` page of `baseUrl`, for the person who started the server. */
  readonly issueStartupPairingUrl: (
    baseUrl: string,
  ) => Effect.Effect<string, EnvironmentAuthInternalError>;
  readonly listClientSessions: (
    currentSessionId: AuthSessionId,
  ) => Effect.Effect<ReadonlyArray<AuthClientSession>, EnvironmentAuthInternalError>;
  readonly revokeSession: (
    sessionId: AuthSessionId,
  ) => Effect.Effect<boolean, EnvironmentAuthInternalError>;
  readonly streamAccess: (
    currentSessionId: AuthSessionId,
  ) => Stream.Stream<AuthAccessStreamEvent, AuthAccessStreamError>;
}

export class EnvironmentAuth extends Context.Service<EnvironmentAuth, EnvironmentAuthShape>()(
  "@starter/server/auth/EnvironmentAuth",
) {}

export const parseBearerToken = (request: HttpServerRequest.HttpServerRequest) => {
  const header = request.headers["authorization"];
  if (header === undefined || !BEARER_PREFIX.test(header)) return undefined;
  const token = header.replace(BEARER_PREFIX, "").trim();
  return token.length > 0 ? token : undefined;
};

export const selectRequestCredential = (
  request: HttpServerRequest.HttpServerRequest,
  cookieName: string,
) => {
  const cookieToken = request.cookies[cookieName];
  if (cookieToken) return { token: cookieToken, source: "cookie" } as const;
  const bearerToken = parseBearerToken(request);
  if (bearerToken !== undefined) return { token: bearerToken, source: "bearer" } as const;
  return undefined;
};

const firstHeaderValue = (value: string | undefined): string | undefined => {
  const first = value?.split(",")[0]?.trim().toLowerCase();
  return first ? first : undefined;
};

/**
 * Cookies span ports, so a cookie credential is only accepted from this server's own origin or a
 * trusted app origin. A missing Origin allows same-origin reads and non-browser clients.
 */
export const isBrowserOriginAllowed = (
  request: HttpServerRequest.HttpServerRequest,
  trustedOrigins: ReadonlySet<string>,
): boolean => {
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  if (request.headers["sec-fetch-site"] === "same-origin") return true;
  if (trustedOrigins.has(origin)) return true;
  if (!URL.canParse(origin)) return false;
  const originHost = new URL(origin).host.toLowerCase();
  return (
    originHost !== "" &&
    (originHost === firstHeaderValue(request.headers.host) ||
      originHost === firstHeaderValue(request.headers["x-forwarded-host"]))
  );
};

const internalError = (operation: string) => (cause: unknown) =>
  new EnvironmentAuthInternalError({ operation, cause });

const make = Effect.gen(function* () {
  const { descriptor } = yield* EnvironmentAuthPolicy.EnvironmentAuthPolicy;
  const config = yield* ServerConfig.ServerConfig;
  const sessions = yield* SessionStore.SessionStore;
  const grants = yield* PairingGrantStore.PairingGrantStore;

  const trustedBrowserOrigins = new Set<string>([
    ...(config.devUrl ? [config.devUrl.origin] : []),
    ...DESKTOP_RENDERER_ORIGINS,
    ...config.devAllowedOrigins,
  ]);

  const verifySessionToken = (token: string) =>
    sessions.verify(token).pipe(
      Effect.catchTags({
        SessionCredentialInvalidError: (error) =>
          Effect.logWarning("Rejected a session credential.", { reason: error.reason }).pipe(
            Effect.andThen(
              Effect.fail(new EnvironmentAuthCredentialError({ reason: "invalid_credential" })),
            ),
          ),
        SessionStoreError: (cause) => Effect.fail(internalError("verify a session")(cause)),
      }),
    );

  const authenticateRequest = Effect.fn("EnvironmentAuth.authenticateRequest")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const credential = selectRequestCredential(request, descriptor.sessionCookieName);
    if (credential === undefined) {
      return yield* new EnvironmentAuthCredentialError({ reason: "missing_credential" });
    }
    if (credential.source === "cookie" && !isBrowserOriginAllowed(request, trustedBrowserOrigins)) {
      yield* Effect.logWarning("Rejected a session cookie from a foreign origin.", {
        origin: request.headers.origin,
      });
      return yield* new EnvironmentAuthCredentialError({ reason: "invalid_credential" });
    }
    return yield* verifySessionToken(credential.token);
  });

  const getSessionState = Effect.fn("EnvironmentAuth.getSessionState")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ) {
    return yield* authenticateRequest(request).pipe(
      Effect.map((session): AuthSessionStatus => ({
        authenticated: true,
        auth: descriptor,
        sessionId: session.sessionId,
        role: session.role,
        scopes: session.scopes,
        sessionMethod: session.method,
        expiresAt: session.expiresAt,
      })),
      Effect.catchTags({
        EnvironmentAuthCredentialError: () =>
          Effect.succeed<AuthSessionStatus>({ authenticated: false, auth: descriptor }),
      }),
    );
  });

  const exchangeBootstrapCredential = Effect.fn("EnvironmentAuth.exchangeBootstrapCredential")(
    function* (input: Parameters<EnvironmentAuthShape["exchangeBootstrapCredential"]>[0]) {
      const grant = yield* grants.consume(input.credential).pipe(
        Effect.catchTags({
          BootstrapCredentialInvalidError: (error) =>
            Effect.logWarning("Rejected a bootstrap credential.", { reason: error.reason }).pipe(
              Effect.andThen(
                Effect.fail(new EnvironmentAuthCredentialError({ reason: "invalid_credential" })),
              ),
            ),
          PairingGrantStoreError: (cause) =>
            Effect.fail(internalError("consume a bootstrap credential")(cause)),
        }),
      );
      const client = deriveAuthClientMetadata(
        input.request,
        grant.method === "desktop-bootstrap" ? "desktop" : "web",
      );
      return yield* sessions
        .issue({
          subject: grant.subject,
          role: grant.role,
          method: input.sessionMethod,
          scopes: grant.scopes,
          client: grant.label === undefined ? client : { ...client, label: grant.label },
        })
        .pipe(Effect.mapError(internalError("issue a session")));
    },
  );

  const issueWebSocketTicket = Effect.fn("EnvironmentAuth.issueWebSocketTicket")(function* (
    sessionId: AuthSessionId,
  ) {
    return yield* sessions
      .issueWebSocketTicket(sessionId, "rpc")
      .pipe(Effect.mapError(internalError("issue a WebSocket ticket")));
  });

  const authenticateWebSocketUpgrade = Effect.fn("EnvironmentAuth.authenticateWebSocketUpgrade")(
    function* (request: HttpServerRequest.HttpServerRequest) {
      const ticket = Option.flatMapNullishOr(requestUrl(request), (url) =>
        url.searchParams.get("wsTicket"),
      ).pipe(Option.filter((value) => value.trim().length > 0));
      if (Option.isNone(ticket)) return yield* authenticateRequest(request);
      return yield* sessions.verifyWebSocketTicket(ticket.value, "rpc").pipe(
        Effect.catchTags({
          SessionCredentialInvalidError: (error) =>
            Effect.logWarning("Rejected a WebSocket ticket.", { reason: error.reason }).pipe(
              Effect.andThen(
                Effect.fail(new EnvironmentAuthCredentialError({ reason: "invalid_credential" })),
              ),
            ),
          SessionStoreError: (cause) =>
            Effect.fail(internalError("verify a WebSocket ticket")(cause)),
        }),
      );
    },
  );

  const createPairingLink = Effect.fn("EnvironmentAuth.createPairingLink")(function* (
    input: Parameters<EnvironmentAuthShape["createPairingLink"]>[0],
  ) {
    const scopes = input.scopes ?? DEFAULT_CLIENT_SCOPES;
    const missing = scopes.find((scope) => !input.creatorScopes.includes(scope));
    if (missing !== undefined) {
      return yield* new EnvironmentAuthScopeError({ requiredScope: missing });
    }
    return yield* grants
      .issueOneTimeToken({
        role: "client",
        scopes,
        subject: PAIRING_LINK_SUBJECT,
        ...(input.label === undefined ? {} : { label: input.label }),
      })
      .pipe(Effect.mapError(internalError("create a pairing link")));
  });

  const issueStartupPairingUrl = Effect.fn("EnvironmentAuth.issueStartupPairingUrl")(function* (
    baseUrl: string,
  ) {
    const issued = yield* grants
      .issueOneTimeToken({
        role: "owner",
        scopes: ALL_AUTH_SCOPES,
        subject: STARTUP_PAIRING_SUBJECT,
      })
      .pipe(Effect.mapError(internalError("issue a startup pairing link")));
    return pairingUrl(baseUrl, issued.credential);
  });

  const listClientSessions = Effect.fn("EnvironmentAuth.listClientSessions")(function* (
    currentSessionId: AuthSessionId,
  ) {
    return yield* sessions
      .listActive(currentSessionId)
      .pipe(Effect.mapError(internalError("list sessions")));
  });

  const revokeSession = Effect.fn("EnvironmentAuth.revokeSession")(function* (
    sessionId: AuthSessionId,
  ) {
    return yield* sessions
      .revoke(sessionId)
      .pipe(Effect.mapError(internalError("revoke a session")));
  });

  const streamAccess = (currentSessionId: AuthSessionId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const sessionChanges = yield* sessions.subscribeChanges;
        const linkChanges = yield* grants.subscribeChanges;
        const snapshot = yield* Effect.all({
          pairingLinks: grants.listActive,
          clientSessions: sessions.listActive(currentSessionId),
        }).pipe(
          Effect.mapError(
            () => new AuthAccessStreamError({ message: "Could not load the access snapshot." }),
          ),
        );
        let revision = 0;
        const live = Stream.merge(
          Stream.fromSubscription(sessionChanges).pipe(
            Stream.map((change): AuthAccessStreamEvent =>
              change.type === "clientUpserted"
                ? {
                    version: 1,
                    revision: ++revision,
                    type: "clientUpserted",
                    payload: {
                      ...change.clientSession,
                      current: change.clientSession.sessionId === currentSessionId,
                    },
                  }
                : {
                    version: 1,
                    revision: ++revision,
                    type: "clientRemoved",
                    payload: { sessionId: change.sessionId },
                  },
            ),
          ),
          Stream.fromSubscription(linkChanges).pipe(
            Stream.map((change): AuthAccessStreamEvent =>
              change.type === "pairingLinkUpserted"
                ? {
                    version: 1,
                    revision: ++revision,
                    type: "pairingLinkUpserted",
                    payload: change.pairingLink,
                  }
                : {
                    version: 1,
                    revision: ++revision,
                    type: "pairingLinkRemoved",
                    payload: { id: change.id },
                  },
            ),
          ),
        );
        return rpcInitialItems<AuthAccessStreamEvent>([
          { version: 1, revision, type: "snapshot", payload: snapshot },
        ]).pipe(Stream.concat(live));
      }),
    );

  return EnvironmentAuth.of({
    descriptor,
    authenticateRequest,
    getSessionState,
    exchangeBootstrapCredential,
    issueWebSocketTicket,
    authenticateWebSocketUpgrade,
    createPairingLink,
    issueStartupPairingUrl,
    listClientSessions,
    revokeSession,
    streamAccess,
  });
});

export const pairingUrl = (baseUrl: string, credential: string): string => {
  const url = new URL(baseUrl);
  url.pathname = "/pair";
  url.search = "";
  // The fragment never reaches server logs or Referer headers.
  url.hash = new URLSearchParams([["token", credential]]).toString();
  return url.toString();
};

export const layer = Layer.effect(EnvironmentAuth, make);
