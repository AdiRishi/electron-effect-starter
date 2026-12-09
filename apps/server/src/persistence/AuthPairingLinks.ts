import { AuthBootstrapMethod, AuthScopes, AuthSessionRole } from "@starter/contracts";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { type PersistenceError, toPersistenceError } from "./Errors.ts";

const AuthPairingLinkRow = Schema.Struct({
  id: Schema.String,
  credential: Schema.String,
  method: AuthBootstrapMethod,
  role: AuthSessionRole,
  subject: Schema.String,
  scopes: Schema.fromJsonString(AuthScopes),
  label: Schema.NullOr(Schema.String),
  createdAt: Schema.DateTimeUtcFromString,
  expiresAt: Schema.DateTimeUtcFromString,
  consumedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  revokedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
});
export type AuthPairingLinkRecord = typeof AuthPairingLinkRow.Type;

type CreateAuthPairingLinkInput = Omit<AuthPairingLinkRecord, "consumedAt" | "revokedAt">;

const CredentialAt = Schema.Struct({ credential: Schema.String, at: Schema.DateTimeUtcFromString });
const At = Schema.Struct({ at: Schema.DateTimeUtcFromString });
const CredentialRequest = Schema.Struct({ credential: Schema.String });
const IdAt = Schema.Struct({ id: Schema.String, at: Schema.DateTimeUtcFromString });

export interface AuthPairingLinkRepositoryShape {
  readonly create: (input: CreateAuthPairingLinkInput) => Effect.Effect<void, PersistenceError>;
  /** Marks an unexpired, unconsumed, unrevoked link consumed and returns it, atomically. */
  readonly consumeAvailable: (
    credential: string,
    now: DateTime.Utc,
  ) => Effect.Effect<Option.Option<AuthPairingLinkRecord>, PersistenceError>;
  readonly getByCredential: (
    credential: string,
  ) => Effect.Effect<Option.Option<AuthPairingLinkRecord>, PersistenceError>;
  readonly listActive: (
    now: DateTime.Utc,
  ) => Effect.Effect<ReadonlyArray<AuthPairingLinkRecord>, PersistenceError>;
  /** False when the link is missing, already revoked, or consumed. */
  readonly revoke: (
    id: string,
    revokedAt: DateTime.Utc,
  ) => Effect.Effect<boolean, PersistenceError>;
}

export class AuthPairingLinkRepository extends Context.Service<
  AuthPairingLinkRepository,
  AuthPairingLinkRepositoryShape
>()("@starter/server/persistence/AuthPairingLinks/AuthPairingLinkRepository") {}

const SELECT_COLUMNS = `
  id,
  credential,
  method,
  role,
  subject,
  scopes_json AS "scopes",
  label,
  created_at AS "createdAt",
  expires_at AS "expiresAt",
  consumed_at AS "consumedAt",
  revoked_at AS "revokedAt"
`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = sql.literal(SELECT_COLUMNS);

  const insert = SqlSchema.void({
    Request: AuthPairingLinkRow,
    execute: (row) => sql`
      INSERT INTO auth_pairing_links (
        id, credential, method, role, subject, scopes_json, label, created_at, expires_at,
        consumed_at, revoked_at
      ) VALUES (
        ${row.id}, ${row.credential}, ${row.method}, ${row.role}, ${row.subject}, ${row.scopes},
        ${row.label}, ${row.createdAt}, ${row.expiresAt}, NULL, NULL
      )
    `,
  });

  const consume = SqlSchema.findOneOption({
    Request: CredentialAt,
    Result: AuthPairingLinkRow,
    execute: ({ credential, at }) => sql`
      UPDATE auth_pairing_links SET consumed_at = ${at}
      WHERE credential = ${credential}
        AND consumed_at IS NULL
        AND revoked_at IS NULL
        AND expires_at > ${at}
      RETURNING ${columns}
    `,
  });

  const findByCredential = SqlSchema.findOneOption({
    Request: CredentialRequest,
    Result: AuthPairingLinkRow,
    execute: ({ credential }) =>
      sql`SELECT ${columns} FROM auth_pairing_links WHERE credential = ${credential}`,
  });

  const findActive = SqlSchema.findAll({
    Request: At,
    Result: AuthPairingLinkRow,
    execute: ({ at }) => sql`
      SELECT ${columns} FROM auth_pairing_links
      WHERE consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ${at}
      ORDER BY created_at DESC, id DESC
    `,
  });

  const revokeUnspent = SqlSchema.findAll({
    Request: IdAt,
    Result: Schema.Struct({ id: Schema.String }),
    execute: ({ id, at }) => sql`
      UPDATE auth_pairing_links SET revoked_at = ${at}
      WHERE id = ${id}
        AND revoked_at IS NULL
        AND consumed_at IS NULL
      RETURNING id AS "id"
    `,
  });

  return AuthPairingLinkRepository.of({
    create: Effect.fn("AuthPairingLinkRepository.create")((input) =>
      insert({ ...input, consumedAt: null, revokedAt: null }).pipe(
        Effect.mapError(toPersistenceError("AuthPairingLinks.create")),
      ),
    ),
    consumeAvailable: Effect.fn("AuthPairingLinkRepository.consumeAvailable")((credential, now) =>
      consume({ credential, at: now }).pipe(
        Effect.mapError(toPersistenceError("AuthPairingLinks.consumeAvailable")),
      ),
    ),
    getByCredential: Effect.fn("AuthPairingLinkRepository.getByCredential")((credential) =>
      findByCredential({ credential }).pipe(
        Effect.mapError(toPersistenceError("AuthPairingLinks.getByCredential")),
      ),
    ),
    listActive: Effect.fn("AuthPairingLinkRepository.listActive")((now) =>
      findActive({ at: now }).pipe(
        Effect.mapError(toPersistenceError("AuthPairingLinks.listActive")),
      ),
    ),
    revoke: Effect.fn("AuthPairingLinkRepository.revoke")((id, revokedAt) =>
      revokeUnspent({ id, at: revokedAt }).pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError(toPersistenceError("AuthPairingLinks.revoke")),
      ),
    ),
  });
});

export const layer = Layer.effect(AuthPairingLinkRepository, make);
