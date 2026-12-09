import * as Schema from "effect/Schema";

import {
  AuthSessionId,
  ClientDeviceType,
  ClientOs,
  ClientSurface,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const AuthScope = Schema.Literals(["app:read", "app:write", "auth:manage"]);
export type AuthScope = typeof AuthScope.Type;
export const AuthScopes = Schema.Array(AuthScope);
export type AuthScopes = typeof AuthScopes.Type;
export const ALL_AUTH_SCOPES: ReadonlyArray<AuthScope> = AuthScope.literals;

export const AuthBootstrapMethod = Schema.Literals(["one-time-token", "desktop-bootstrap"]);
export type AuthBootstrapMethod = typeof AuthBootstrapMethod.Type;

export const AuthSessionMethod = Schema.Literals([
  "browser-session-cookie",
  "bearer-session-token",
]);
export type AuthSessionMethod = typeof AuthSessionMethod.Type;

export const AuthSessionRole = Schema.Literals(["owner", "client"]);
export type AuthSessionRole = typeof AuthSessionRole.Type;

/** Carries a WebSocket ticket on the RPC socket upgrade. */
export const WS_TICKET_QUERY_PARAM = "wsTicket";

export const ServerAuthDescriptor = Schema.Struct({
  sessionCookieName: TrimmedNonEmptyString,
});
export type ServerAuthDescriptor = typeof ServerAuthDescriptor.Type;

export const AuthClientMetadata = Schema.Struct({
  label: Schema.optionalKey(TrimmedNonEmptyString),
  surface: Schema.optionalKey(ClientSurface),
  deviceType: ClientDeviceType,
  os: Schema.optionalKey(ClientOs),
  browser: Schema.optionalKey(TrimmedNonEmptyString),
  ipAddress: Schema.optionalKey(TrimmedNonEmptyString),
  userAgent: Schema.optionalKey(TrimmedNonEmptyString),
});
export type AuthClientMetadata = typeof AuthClientMetadata.Type;

export const AuthBootstrapInput = Schema.Struct({
  credential: TrimmedNonEmptyString,
  /** Clients that cannot hold the session cookie, such as the desktop renderer, ask for a bearer token. */
  sessionMethod: Schema.optionalKey(AuthSessionMethod),
  /** Names the session in the server's client list unless the pairing link has a label. */
  clientLabel: Schema.optionalKey(TrimmedNonEmptyString),
});
export type AuthBootstrapInput = typeof AuthBootstrapInput.Type;

const authBootstrapResultFields = {
  authenticated: Schema.Literal(true),
  sessionId: AuthSessionId,
  role: AuthSessionRole,
  scopes: AuthScopes,
  expiresAt: Schema.DateTimeUtc,
};

export const AuthBootstrapResult = Schema.Union([
  Schema.Struct({
    ...authBootstrapResultFields,
    sessionMethod: Schema.Literal("browser-session-cookie"),
  }),
  Schema.Struct({
    ...authBootstrapResultFields,
    sessionMethod: Schema.Literal("bearer-session-token"),
    sessionToken: Schema.RedactedFromValue(TrimmedNonEmptyString),
  }),
]);
export type AuthBootstrapResult = typeof AuthBootstrapResult.Type;

export const AuthSessionStatus = Schema.Struct({
  authenticated: Schema.Boolean,
  auth: ServerAuthDescriptor,
  sessionId: Schema.optionalKey(AuthSessionId),
  role: Schema.optionalKey(AuthSessionRole),
  scopes: Schema.optionalKey(AuthScopes),
  sessionMethod: Schema.optionalKey(AuthSessionMethod),
  expiresAt: Schema.optionalKey(Schema.DateTimeUtc),
});
export type AuthSessionStatus = typeof AuthSessionStatus.Type;

export const AuthWsTicketResult = Schema.Struct({
  ticket: Schema.RedactedFromValue(TrimmedNonEmptyString),
  expiresAt: Schema.DateTimeUtc,
});
export type AuthWsTicketResult = typeof AuthWsTicketResult.Type;

export const AuthCreatePairingLinkInput = Schema.Struct({
  label: Schema.optionalKey(TrimmedNonEmptyString),
  scopes: Schema.optionalKey(AuthScopes),
});
export type AuthCreatePairingLinkInput = typeof AuthCreatePairingLinkInput.Type;

export const AuthPairingLinkResult = Schema.Struct({
  id: TrimmedNonEmptyString,
  credential: Schema.RedactedFromValue(TrimmedNonEmptyString),
  label: Schema.optionalKey(TrimmedNonEmptyString),
  scopes: AuthScopes,
  expiresAt: Schema.DateTimeUtc,
});
export type AuthPairingLinkResult = typeof AuthPairingLinkResult.Type;

export const AuthRevokePairingLinkInput = Schema.Struct({
  id: TrimmedNonEmptyString,
});
export type AuthRevokePairingLinkInput = typeof AuthRevokePairingLinkInput.Type;

export const AuthPairingLinkRevokeResult = Schema.Struct({
  revoked: Schema.Boolean,
});
export type AuthPairingLinkRevokeResult = typeof AuthPairingLinkRevokeResult.Type;

export const AuthPairingLink = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: Schema.optionalKey(TrimmedNonEmptyString),
  scopes: AuthScopes,
  createdAt: Schema.DateTimeUtc,
  expiresAt: Schema.DateTimeUtc,
});
export type AuthPairingLink = typeof AuthPairingLink.Type;

export const AuthClientSession = Schema.Struct({
  sessionId: AuthSessionId,
  subject: TrimmedNonEmptyString,
  role: AuthSessionRole,
  scopes: AuthScopes,
  method: AuthSessionMethod,
  client: AuthClientMetadata,
  issuedAt: Schema.DateTimeUtc,
  expiresAt: Schema.DateTimeUtc,
  lastConnectedAt: Schema.NullOr(Schema.DateTimeUtc),
  connected: Schema.Boolean,
  current: Schema.Boolean,
});
export type AuthClientSession = typeof AuthClientSession.Type;

export const RevokeSessionInput = Schema.Struct({
  sessionId: AuthSessionId,
});
export type RevokeSessionInput = typeof RevokeSessionInput.Type;

export const AuthAccessSnapshot = Schema.Struct({
  pairingLinks: Schema.Array(AuthPairingLink),
  clientSessions: Schema.Array(AuthClientSession),
});
export type AuthAccessSnapshot = typeof AuthAccessSnapshot.Type;

export const AuthAccessStreamSnapshotEvent = Schema.Struct({
  version: Schema.Literal(1),
  revision: Schema.Number,
  type: Schema.Literal("snapshot"),
  payload: AuthAccessSnapshot,
});
export type AuthAccessStreamSnapshotEvent = typeof AuthAccessStreamSnapshotEvent.Type;

export const AuthAccessStreamPairingLinkUpsertedEvent = Schema.Struct({
  version: Schema.Literal(1),
  revision: Schema.Number,
  type: Schema.Literal("pairingLinkUpserted"),
  payload: AuthPairingLink,
});
export type AuthAccessStreamPairingLinkUpsertedEvent =
  typeof AuthAccessStreamPairingLinkUpsertedEvent.Type;

export const AuthAccessStreamPairingLinkRemovedEvent = Schema.Struct({
  version: Schema.Literal(1),
  revision: Schema.Number,
  type: Schema.Literal("pairingLinkRemoved"),
  payload: Schema.Struct({ id: TrimmedNonEmptyString }),
});
export type AuthAccessStreamPairingLinkRemovedEvent =
  typeof AuthAccessStreamPairingLinkRemovedEvent.Type;

export const AuthAccessStreamClientUpsertedEvent = Schema.Struct({
  version: Schema.Literal(1),
  revision: Schema.Number,
  type: Schema.Literal("clientUpserted"),
  payload: AuthClientSession,
});
export type AuthAccessStreamClientUpsertedEvent = typeof AuthAccessStreamClientUpsertedEvent.Type;

export const AuthAccessStreamClientRemovedEvent = Schema.Struct({
  version: Schema.Literal(1),
  revision: Schema.Number,
  type: Schema.Literal("clientRemoved"),
  payload: Schema.Struct({ sessionId: AuthSessionId }),
});
export type AuthAccessStreamClientRemovedEvent = typeof AuthAccessStreamClientRemovedEvent.Type;

export const AuthAccessStreamEvent = Schema.Union([
  AuthAccessStreamSnapshotEvent,
  AuthAccessStreamPairingLinkUpsertedEvent,
  AuthAccessStreamPairingLinkRemovedEvent,
  AuthAccessStreamClientUpsertedEvent,
  AuthAccessStreamClientRemovedEvent,
]);
export type AuthAccessStreamEvent = typeof AuthAccessStreamEvent.Type;

export class AuthAccessStreamError extends Schema.TaggedError<
  AuthAccessStreamError,
  { readonly brand: unique symbol }
>()("AuthAccessStreamError", { message: Schema.String }) {}

export class EnvironmentAuthorizationError extends Schema.TaggedError<
  EnvironmentAuthorizationError,
  { readonly brand: unique symbol }
>()("EnvironmentAuthorizationError", {
  message: Schema.String,
  requiredScope: AuthScope,
}) {}
