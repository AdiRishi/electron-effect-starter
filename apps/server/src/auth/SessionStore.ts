import {
  AuthScopes,
  AuthSessionId,
  AuthSessionMethod,
  AuthSessionRole,
  type AuthClientMetadata,
  type AuthClientSession,
} from "@starter/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as PayloadSigner from "./PayloadSigner.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";

export interface IssuedSession {
  readonly sessionId: AuthSessionId;
  readonly token: string;
  readonly role: AuthSessionRole;
  readonly method: AuthSessionMethod;
  readonly scopes: AuthScopes;
  readonly expiresAt: DateTime.Utc;
}

export interface VerifiedSession {
  readonly sessionId: AuthSessionId;
  readonly subject: string;
  readonly role: AuthSessionRole;
  readonly method: AuthSessionMethod;
  readonly scopes: AuthScopes;
  readonly client: AuthClientMetadata;
  readonly expiresAt: DateTime.Utc;
}

type SessionChange =
  | { readonly type: "clientUpserted"; readonly clientSession: AuthClientSession }
  | { readonly type: "clientRemoved"; readonly sessionId: AuthSessionId };

/** The presented credential does not name a live session. The reason stays server-side. */
class SessionCredentialInvalidError extends Schema.TaggedError<
  SessionCredentialInvalidError,
  { readonly brand: unique symbol }
>()("SessionCredentialInvalidError", {
  reason: Schema.Literals([
    "malformed",
    "bad_signature",
    "bad_payload",
    "expired",
    "unknown_session",
    "revoked",
    "wrong_audience",
  ]),
  sessionId: Schema.optionalKey(AuthSessionId),
}) {
  override get message(): string {
    return `Session credential rejected (${this.reason}).`;
  }
}

export class SessionStoreError extends Schema.TaggedError<
  SessionStoreError,
  { readonly brand: unique symbol }
>()("SessionStoreError", { operation: Schema.String, cause: Schema.Defect() }) {
  override get message(): string {
    return `Session store failed to ${this.operation}.`;
  }
}

const WebSocketTicketAudience = Schema.Literals(["rpc"]);
type WebSocketTicketAudience = typeof WebSocketTicketAudience.Type;

export interface SessionStoreShape {
  readonly issue: (input: {
    readonly subject: string;
    readonly role: AuthSessionRole;
    readonly method: AuthSessionMethod;
    readonly scopes: AuthScopes;
    readonly client: AuthClientMetadata;
    readonly ttl?: Duration.Duration;
    /** Revoked in the same transaction that creates the new session. */
    readonly replaceSessionId?: AuthSessionId;
    /**
     * Atomically revoke active sessions with the same subject and method
     * before storing this session.
     */
    readonly replaceActiveForSubjectAndMethod?: boolean;
  }) => Effect.Effect<IssuedSession, SessionStoreError>;
  readonly verify: (
    token: string,
  ) => Effect.Effect<VerifiedSession, SessionCredentialInvalidError | SessionStoreError>;
  /** A short-lived ticket for a socket upgrade, where browsers cannot send headers. */
  readonly issueWebSocketTicket: (
    sessionId: AuthSessionId,
    audience: WebSocketTicketAudience,
  ) => Effect.Effect<
    { readonly ticket: string; readonly expiresAt: DateTime.Utc },
    SessionStoreError
  >;
  readonly verifyWebSocketTicket: (
    ticket: string,
    audience: WebSocketTicketAudience,
  ) => Effect.Effect<VerifiedSession, SessionCredentialInvalidError | SessionStoreError>;
  readonly listActive: (
    currentSessionId: AuthSessionId | undefined,
  ) => Effect.Effect<ReadonlyArray<AuthClientSession>, SessionStoreError>;
  /** False when no live session has this ID. */
  readonly revoke: (sessionId: AuthSessionId) => Effect.Effect<boolean, SessionStoreError>;
  /**
   * Changes to the client session list. Subscribe before reading a snapshot so no change falls
   * between them. `current` is always false; the subscriber knows its own session.
   */
  readonly subscribeChanges: Effect.Effect<PubSub.Subscription<SessionChange>, never, Scope.Scope>;
  /** Completes when the session is revoked, deleted or expires. */
  readonly awaitInvalidation: (sessionId: AuthSessionId) => Effect.Effect<void, SessionStoreError>;
  readonly markConnected: (sessionId: AuthSessionId) => Effect.Effect<void>;
  readonly markDisconnected: (sessionId: AuthSessionId) => Effect.Effect<void>;
}

export class SessionStore extends Context.Service<SessionStore, SessionStoreShape>()(
  "@starter/server/auth/SessionStore",
) {}

const SIGNING_SECRET_NAME = "server-signing-key";
const DEFAULT_SESSION_TTL = Duration.days(30);
const WEBSOCKET_TICKET_TTL = Duration.minutes(5);

const SessionClaims = Schema.Struct({
  v: Schema.Literal(1),
  kind: Schema.Literal("session"),
  sid: AuthSessionId,
  sub: Schema.String,
  role: AuthSessionRole,
  scopes: AuthScopes,
  method: AuthSessionMethod,
  iat: Schema.Number,
  exp: Schema.Number,
});

const WebSocketClaims = Schema.Struct({
  v: Schema.Literal(1),
  kind: Schema.Literal("websocket"),
  sid: AuthSessionId,
  aud: WebSocketTicketAudience,
  iat: Schema.Number,
  exp: Schema.Number,
});

const SessionClaimsJson = Schema.fromJsonString(SessionClaims);
const WebSocketClaimsJson = Schema.fromJsonString(WebSocketClaims);
const encodeSessionClaims = Schema.encodeEffect(SessionClaimsJson);
const decodeSessionClaims = Schema.decodeUnknownEffect(SessionClaimsJson);
const encodeWebSocketClaims = Schema.encodeEffect(WebSocketClaimsJson);
const decodeWebSocketClaims = Schema.decodeUnknownEffect(WebSocketClaimsJson);

const utf8 = new TextEncoder();

const storeError = (operation: string) => (cause: unknown) =>
  new SessionStoreError({ operation, cause });

const toClientSession = (
  record: AuthSessions.AuthSessionRecord,
  connected: boolean,
  currentSessionId: AuthSessionId | undefined,
): AuthClientSession => ({
  sessionId: record.sessionId,
  subject: record.subject,
  role: record.role,
  scopes: record.scopes,
  method: record.method,
  client: record.client,
  issuedAt: record.issuedAt,
  expiresAt: record.expiresAt,
  lastConnectedAt: record.lastConnectedAt,
  connected,
  current: record.sessionId === currentSessionId,
});

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const sessions = yield* AuthSessions.AuthSessionRepository;
  const signer = yield* PayloadSigner.fromSecret(
    yield* secrets.getOrCreateRandom(SIGNING_SECRET_NAME, 32),
  );
  const connectedRef = yield* Ref.make(new Map<AuthSessionId, number>());
  const changes = yield* PubSub.unbounded<SessionChange>();
  // A session write and the change it publishes happen under one permit, so a state read before a
  // revocation can never publish after that revocation's clientRemoved.
  const publishLock = yield* Semaphore.make(1);

  const sign = Effect.fnUntraced(function* (encodedClaims: string) {
    const payload = Base64Url.encode(utf8.encode(encodedClaims));
    return `${payload}.${yield* signer.sign(payload)}`;
  });

  /** Verifies the signature and returns the decoded JSON payload. */
  const openSigned = Effect.fnUntraced(function* (token: string) {
    const [payload, signature, ...rest] = token.split(".");
    if (!payload || !signature || rest.length > 0) {
      return yield* new SessionCredentialInvalidError({ reason: "malformed" });
    }
    if (!(yield* signer.verify(payload, signature))) {
      return yield* new SessionCredentialInvalidError({ reason: "bad_signature" });
    }
    const decoded = Base64Url.decodeString(payload);
    if (Result.isFailure(decoded)) {
      return yield* new SessionCredentialInvalidError({ reason: "bad_payload" });
    }
    return decoded.success;
  });

  const readSession = (sessionId: AuthSessionId) =>
    sessions.getById(sessionId).pipe(Effect.mapError(storeError("read session")));

  const loadLiveSession = Effect.fnUntraced(function* (sessionId: AuthSessionId) {
    const row = yield* readSession(sessionId);
    if (Option.isNone(row)) {
      return yield* new SessionCredentialInvalidError({ reason: "unknown_session", sessionId });
    }
    if (row.value.revokedAt !== null) {
      return yield* new SessionCredentialInvalidError({ reason: "revoked", sessionId });
    }
    const now = yield* DateTime.now;
    if (DateTime.isLessThanOrEqualTo(row.value.expiresAt, now)) {
      return yield* new SessionCredentialInvalidError({ reason: "expired", sessionId });
    }
    return row.value;
  });

  const toVerified = (record: AuthSessions.AuthSessionRecord): VerifiedSession => ({
    sessionId: record.sessionId,
    subject: record.subject,
    role: record.role,
    method: record.method,
    scopes: record.scopes,
    client: record.client,
    expiresAt: record.expiresAt,
  });

  const forgetConnections = (sessionIds: ReadonlyArray<AuthSessionId>) =>
    Ref.update(connectedRef, (current) => {
      const next = new Map(current);
      for (const sessionId of sessionIds) next.delete(sessionId);
      return next;
    });

  /** Callers hold `publishLock`. */
  const publishSessionState = Effect.fnUntraced(function* (sessionId: AuthSessionId) {
    const row = yield* readSession(sessionId);
    const connected = (yield* Ref.get(connectedRef)).has(sessionId);
    const now = yield* DateTime.now;
    if (
      Option.isNone(row) ||
      row.value.revokedAt !== null ||
      (!connected && DateTime.isLessThanOrEqualTo(row.value.expiresAt, now))
    ) {
      yield* PubSub.publish(changes, { type: "clientRemoved", sessionId });
      return;
    }
    yield* PubSub.publish(changes, {
      type: "clientUpserted",
      clientSession: toClientSession(row.value, connected, undefined),
    });
  });

  const issue = Effect.fn("SessionStore.issue")(function* (
    input: Parameters<SessionStoreShape["issue"]>[0],
  ) {
    const sessionId = AuthSessionId.make(
      yield* random.uuidV4().pipe(Effect.mapError(storeError("issue"))),
    );
    const issuedAt = yield* DateTime.now;
    const expiresAt = DateTime.addDuration(issuedAt, input.ttl ?? DEFAULT_SESSION_TTL);
    const record = {
      sessionId,
      subject: input.subject,
      role: input.role,
      method: input.method,
      scopes: input.scopes,
      client: input.client,
      issuedAt,
      expiresAt,
    };
    yield* publishLock.withPermits(1)(
      Effect.gen(function* () {
        const replacedSessionIds = yield* (
          input.replaceSessionId !== undefined || input.replaceActiveForSubjectAndMethod
            ? sessions.createReplacingActive(record, input.replaceSessionId)
            : sessions.create(record).pipe(Effect.as<ReadonlyArray<AuthSessionId>>([]))
        ).pipe(Effect.mapError(storeError("issue")));
        if (replacedSessionIds.length > 0) {
          yield* forgetConnections(replacedSessionIds);
          yield* PubSub.publishAll(
            changes,
            replacedSessionIds.map((replacedSessionId): SessionChange => ({
              type: "clientRemoved",
              sessionId: replacedSessionId,
            })),
          );
        }
        yield* publishSessionState(sessionId).pipe(Effect.ignore({ log: true }));
      }),
    );
    const claims = yield* encodeSessionClaims({
      v: 1,
      kind: "session",
      sid: sessionId,
      sub: input.subject,
      role: input.role,
      scopes: input.scopes,
      method: input.method,
      iat: issuedAt.epochMilliseconds,
      exp: expiresAt.epochMilliseconds,
    }).pipe(Effect.mapError(storeError("issue")));
    const token = yield* sign(claims);
    return {
      sessionId,
      token,
      role: input.role,
      method: input.method,
      scopes: input.scopes,
      expiresAt,
    } satisfies IssuedSession;
  });

  const verify = Effect.fn("SessionStore.verify")(function* (token: string) {
    const claims = yield* decodeSessionClaims(yield* openSigned(token)).pipe(
      Effect.mapError(() => new SessionCredentialInvalidError({ reason: "bad_payload" })),
    );
    const now = yield* DateTime.now;
    if (claims.exp <= now.epochMilliseconds) {
      return yield* new SessionCredentialInvalidError({ reason: "expired", sessionId: claims.sid });
    }
    // The row, not the token, holds the scopes: a revoked or narrowed session takes effect at once.
    return toVerified(yield* loadLiveSession(claims.sid));
  });

  const issueWebSocketTicket = Effect.fn("SessionStore.issueWebSocketTicket")(function* (
    sessionId: AuthSessionId,
    audience: WebSocketTicketAudience,
  ) {
    const issuedAt = yield* DateTime.now;
    const expiresAt = DateTime.addDuration(issuedAt, WEBSOCKET_TICKET_TTL);
    const claims = yield* encodeWebSocketClaims({
      v: 1,
      kind: "websocket",
      sid: sessionId,
      aud: audience,
      iat: issuedAt.epochMilliseconds,
      exp: expiresAt.epochMilliseconds,
    }).pipe(Effect.mapError(storeError("issue websocket ticket")));
    return { ticket: yield* sign(claims), expiresAt };
  });

  const verifyWebSocketTicket = Effect.fn("SessionStore.verifyWebSocketTicket")(function* (
    ticket: string,
    audience: WebSocketTicketAudience,
  ) {
    const claims = yield* decodeWebSocketClaims(yield* openSigned(ticket)).pipe(
      Effect.mapError(() => new SessionCredentialInvalidError({ reason: "bad_payload" })),
    );
    if (claims.aud !== audience) {
      return yield* new SessionCredentialInvalidError({
        reason: "wrong_audience",
        sessionId: claims.sid,
      });
    }
    const now = yield* DateTime.now;
    if (claims.exp <= now.epochMilliseconds) {
      return yield* new SessionCredentialInvalidError({ reason: "expired", sessionId: claims.sid });
    }
    return toVerified(yield* loadLiveSession(claims.sid));
  });

  const listActive = Effect.fn("SessionStore.listActive")(function* (
    currentSessionId: AuthSessionId | undefined,
  ) {
    const now = yield* DateTime.now;
    const connected = yield* Ref.get(connectedRef);
    const rows = yield* sessions.listActive(now).pipe(Effect.mapError(storeError("list sessions")));
    return rows.map((row) => toClientSession(row, connected.has(row.sessionId), currentSessionId));
  });

  const revoke = Effect.fn("SessionStore.revoke")(function* (sessionId: AuthSessionId) {
    const revokedAt = yield* DateTime.now;
    const revoked = yield* sessions
      .revoke(sessionId, revokedAt)
      .pipe(Effect.mapError(storeError("revoke session")));
    if (revoked) {
      yield* forgetConnections([sessionId]);
      yield* PubSub.publish(changes, { type: "clientRemoved", sessionId });
    }
    return revoked;
  }, publishLock.withPermits(1));

  const awaitInvalidation = Effect.fn("SessionStore.awaitInvalidation")(function* (
    sessionId: AuthSessionId,
  ) {
    // Subscribe before reading: a revocation can race with the socket upgrade.
    const subscription = yield* PubSub.subscribe(changes);
    const removed = Effect.gen(function* () {
      while (true) {
        const change = yield* PubSub.take(subscription);
        if (change.type === "clientRemoved" && change.sessionId === sessionId) return;
      }
    });
    const row = yield* readSession(sessionId);
    if (Option.isNone(row) || row.value.revokedAt !== null) return;
    const now = yield* DateTime.now;
    const remaining = DateTime.distance(now, row.value.expiresAt);
    if (!Duration.isGreaterThan(remaining, Duration.zero)) return;
    yield* removed.pipe(Effect.timeoutOption(remaining));
  }, Effect.scoped);

  const markConnected = (sessionId: AuthSessionId) =>
    Ref.modify(connectedRef, (current) => {
      const next = new Map(current);
      const count = next.get(sessionId) ?? 0;
      next.set(sessionId, count + 1);
      return [count === 0, next] as const;
    }).pipe(
      Effect.flatMap((firstConnection) =>
        firstConnection
          ? DateTime.now.pipe(
              Effect.flatMap((at) => sessions.setLastConnectedAt(sessionId, at)),
              Effect.mapError(storeError("mark connected")),
              Effect.andThen(publishSessionState(sessionId)),
              publishLock.withPermits(1),
            )
          : Effect.void,
      ),
      Effect.catchCause((cause) =>
        Effect.logError("Failed to publish a connected session update.", { sessionId, cause }),
      ),
      Effect.withSpan("SessionStore.markConnected"),
    );

  const markDisconnected = (sessionId: AuthSessionId) =>
    Ref.modify(connectedRef, (current) => {
      const next = new Map(current);
      const remaining = (next.get(sessionId) ?? 0) - 1;
      if (remaining > 0) next.set(sessionId, remaining);
      else next.delete(sessionId);
      return [remaining <= 0, next] as const;
    }).pipe(
      Effect.flatMap((lastConnection) =>
        lastConnection ? publishLock.withPermits(1)(publishSessionState(sessionId)) : Effect.void,
      ),
      Effect.catchCause((cause) =>
        Effect.logError("Failed to publish a disconnected session update.", { sessionId, cause }),
      ),
      Effect.withSpan("SessionStore.markDisconnected"),
    );

  return SessionStore.of({
    issue,
    verify,
    issueWebSocketTicket,
    verifyWebSocketTicket,
    listActive,
    revoke,
    subscribeChanges: PubSub.subscribe(changes),
    awaitInvalidation,
    markConnected,
    markDisconnected,
  });
});

export const layer = Layer.effect(SessionStore, make);
