import {
  AuthScopes,
  AuthSessionId,
  AuthSessionMethod,
  AuthSessionRole,
  ClientDeviceType,
  ClientOs,
  ClientSurface,
  type AuthClientMetadata,
} from "@starter/contracts";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { type PersistenceError, toPersistenceError } from "./Errors.ts";

export interface AuthSessionRecord {
  readonly sessionId: AuthSessionId;
  readonly subject: string;
  readonly role: AuthSessionRole;
  readonly method: AuthSessionMethod;
  readonly scopes: AuthScopes;
  readonly client: AuthClientMetadata;
  readonly issuedAt: DateTime.Utc;
  readonly expiresAt: DateTime.Utc;
  readonly lastConnectedAt: DateTime.Utc | null;
  readonly revokedAt: DateTime.Utc | null;
}

const NullableText = Schema.NullOr(Schema.String);

const AuthSessionRow = Schema.Struct({
  sessionId: AuthSessionId,
  subject: Schema.String,
  role: AuthSessionRole,
  method: AuthSessionMethod,
  scopes: Schema.fromJsonString(AuthScopes),
  clientLabel: NullableText,
  clientSurface: Schema.NullOr(ClientSurface),
  clientDeviceType: ClientDeviceType,
  clientOs: Schema.NullOr(ClientOs),
  clientBrowser: NullableText,
  clientIpAddress: NullableText,
  clientUserAgent: NullableText,
  issuedAt: Schema.DateTimeUtcFromString,
  expiresAt: Schema.DateTimeUtcFromString,
  lastConnectedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  revokedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
});
type AuthSessionRow = typeof AuthSessionRow.Type;

const nonEmpty = (value: string | null | undefined) =>
  value === null || value === undefined || value.trim() === "" ? undefined : value.trim();

const toRecord = (row: AuthSessionRow): AuthSessionRecord => {
  const label = nonEmpty(row.clientLabel);
  const browser = nonEmpty(row.clientBrowser);
  const ipAddress = nonEmpty(row.clientIpAddress);
  const userAgent = nonEmpty(row.clientUserAgent);
  return {
    sessionId: row.sessionId,
    subject: row.subject,
    role: row.role,
    method: row.method,
    scopes: row.scopes,
    client: {
      deviceType: row.clientDeviceType,
      ...(label === undefined ? {} : { label }),
      ...(row.clientSurface === null ? {} : { surface: row.clientSurface }),
      ...(row.clientOs === null ? {} : { os: row.clientOs }),
      ...(browser === undefined ? {} : { browser }),
      ...(ipAddress === undefined ? {} : { ipAddress }),
      ...(userAgent === undefined ? {} : { userAgent }),
    },
    issuedAt: row.issuedAt,
    expiresAt: row.expiresAt,
    lastConnectedAt: row.lastConnectedAt,
    revokedAt: row.revokedAt,
  };
};

type NewAuthSessionRecord = Omit<AuthSessionRecord, "lastConnectedAt" | "revokedAt">;

const toRow = (record: NewAuthSessionRecord): AuthSessionRow => ({
  sessionId: record.sessionId,
  subject: record.subject,
  role: record.role,
  method: record.method,
  scopes: record.scopes,
  clientLabel: record.client.label ?? null,
  clientSurface: record.client.surface ?? null,
  clientDeviceType: record.client.deviceType,
  clientOs: record.client.os ?? null,
  clientBrowser: record.client.browser ?? null,
  clientIpAddress: record.client.ipAddress ?? null,
  clientUserAgent: record.client.userAgent ?? null,
  issuedAt: record.issuedAt,
  expiresAt: record.expiresAt,
  lastConnectedAt: null,
  revokedAt: null,
});

const SessionAt = Schema.Struct({ sessionId: AuthSessionId, at: Schema.DateTimeUtcFromString });
const At = Schema.Struct({ at: Schema.DateTimeUtcFromString });
const SessionIdRequest = Schema.Struct({ sessionId: AuthSessionId });
const SessionIdRow = Schema.Struct({ sessionId: AuthSessionId });

export interface AuthSessionRepositoryShape {
  readonly create: (record: NewAuthSessionRecord) => Effect.Effect<void, PersistenceError>;
  /**
   * Creates `record` and, in the same transaction, revokes the live sessions with its method that
   * it replaces: `replaceSessionId`, or else every session with its subject. Returns the revoked
   * session IDs.
   */
  readonly createReplacingActive: (
    record: NewAuthSessionRecord,
    replaceSessionId: AuthSessionId | undefined,
  ) => Effect.Effect<ReadonlyArray<AuthSessionId>, PersistenceError>;
  readonly getById: (
    sessionId: AuthSessionId,
  ) => Effect.Effect<Option.Option<AuthSessionRecord>, PersistenceError>;
  /** Sessions that are neither revoked nor expired at `now`, newest first. */
  readonly listActive: (
    now: DateTime.Utc,
  ) => Effect.Effect<ReadonlyArray<AuthSessionRecord>, PersistenceError>;
  /** False when the session is missing, already revoked, or expired at `revokedAt`. */
  readonly revoke: (
    sessionId: AuthSessionId,
    revokedAt: DateTime.Utc,
  ) => Effect.Effect<boolean, PersistenceError>;
  readonly setLastConnectedAt: (
    sessionId: AuthSessionId,
    at: DateTime.Utc,
  ) => Effect.Effect<void, PersistenceError>;
}

export class AuthSessionRepository extends Context.Service<
  AuthSessionRepository,
  AuthSessionRepositoryShape
>()("@starter/server/persistence/AuthSessions/AuthSessionRepository") {}

const SELECT_COLUMNS = `
  session_id AS "sessionId",
  subject,
  role,
  method,
  scopes_json AS "scopes",
  client_label AS "clientLabel",
  client_surface AS "clientSurface",
  client_device_type AS "clientDeviceType",
  client_os AS "clientOs",
  client_browser AS "clientBrowser",
  client_ip_address AS "clientIpAddress",
  client_user_agent AS "clientUserAgent",
  issued_at AS "issuedAt",
  expires_at AS "expiresAt",
  last_connected_at AS "lastConnectedAt",
  revoked_at AS "revokedAt"
`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = sql.literal(SELECT_COLUMNS);

  const insert = SqlSchema.void({
    Request: AuthSessionRow,
    execute: (row) => sql`
      INSERT INTO auth_sessions (
        session_id, subject, role, method, scopes_json, client_label, client_surface,
        client_device_type, client_os, client_browser, client_ip_address, client_user_agent,
        issued_at, expires_at, last_connected_at, revoked_at
      ) VALUES (
        ${row.sessionId}, ${row.subject}, ${row.role}, ${row.method}, ${row.scopes},
        ${row.clientLabel}, ${row.clientSurface}, ${row.clientDeviceType}, ${row.clientOs},
        ${row.clientBrowser}, ${row.clientIpAddress}, ${row.clientUserAgent}, ${row.issuedAt},
        ${row.expiresAt}, NULL, NULL
      )
    `,
  });

  const findById = SqlSchema.findOneOption({
    Request: SessionIdRequest,
    Result: AuthSessionRow,
    execute: ({ sessionId }) =>
      sql`SELECT ${columns} FROM auth_sessions WHERE session_id = ${sessionId}`,
  });

  const findActive = SqlSchema.findAll({
    Request: At,
    Result: AuthSessionRow,
    execute: ({ at }) => sql`
      SELECT ${columns} FROM auth_sessions
      WHERE revoked_at IS NULL AND expires_at > ${at}
      ORDER BY issued_at DESC, session_id DESC
    `,
  });

  const revokeOne = SqlSchema.findAll({
    Request: SessionAt,
    Result: SessionIdRow,
    execute: ({ sessionId, at }) => sql`
      UPDATE auth_sessions SET revoked_at = ${at}
      WHERE session_id = ${sessionId} AND revoked_at IS NULL AND expires_at > ${at}
      RETURNING session_id AS "sessionId"
    `,
  });

  const revokeActiveSessionsForReplacement = SqlSchema.findAll({
    Request: Schema.Struct({
      session: AuthSessionRow,
      revokedAt: Schema.DateTimeUtcFromString,
      replaceSessionId: Schema.optionalKey(AuthSessionId),
    }),
    Result: SessionIdRow,
    execute: ({ session, revokedAt, replaceSessionId }) => sql`
      UPDATE auth_sessions
      SET revoked_at = ${revokedAt}
      WHERE ${
        replaceSessionId === undefined
          ? sql`subject = ${session.subject}`
          : sql`session_id = ${replaceSessionId}`
      }
        AND method = ${session.method}
        AND revoked_at IS NULL
        AND expires_at > ${revokedAt}
      RETURNING session_id AS "sessionId"
    `,
  });

  const touch = SqlSchema.void({
    Request: SessionAt,
    execute: ({ sessionId, at }) =>
      sql`UPDATE auth_sessions SET last_connected_at = ${at} WHERE session_id = ${sessionId}`,
  });

  return AuthSessionRepository.of({
    create: Effect.fn("AuthSessionRepository.create")((record) =>
      insert(toRow(record)).pipe(Effect.mapError(toPersistenceError("AuthSessions.create"))),
    ),
    createReplacingActive: Effect.fn("AuthSessionRepository.createReplacingActive")(
      (record, replaceSessionId) => {
        const session = toRow(record);
        return revokeActiveSessionsForReplacement({
          session,
          revokedAt: record.issuedAt,
          ...(replaceSessionId === undefined ? {} : { replaceSessionId }),
        }).pipe(
          Effect.flatMap((revokedRows) =>
            insert(session).pipe(Effect.as(revokedRows.map((row) => row.sessionId))),
          ),
          sql.withTransaction,
          Effect.mapError(toPersistenceError("AuthSessions.createReplacingActive")),
        );
      },
    ),
    getById: Effect.fn("AuthSessionRepository.getById")((sessionId) =>
      findById({ sessionId }).pipe(
        Effect.map(Option.map(toRecord)),
        Effect.mapError(toPersistenceError("AuthSessions.getById")),
      ),
    ),
    listActive: Effect.fn("AuthSessionRepository.listActive")((now) =>
      findActive({ at: now }).pipe(
        Effect.map((rows) => rows.map(toRecord)),
        Effect.mapError(toPersistenceError("AuthSessions.listActive")),
      ),
    ),
    revoke: Effect.fn("AuthSessionRepository.revoke")((sessionId, revokedAt) =>
      revokeOne({ sessionId, at: revokedAt }).pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError(toPersistenceError("AuthSessions.revoke")),
      ),
    ),
    setLastConnectedAt: Effect.fn("AuthSessionRepository.setLastConnectedAt")((sessionId, at) =>
      touch({ sessionId, at }).pipe(
        Effect.mapError(toPersistenceError("AuthSessions.setLastConnectedAt")),
      ),
    ),
  });
});

export const layer = Layer.effect(AuthSessionRepository, make);
