import {
  ALL_AUTH_SCOPES,
  type AuthBootstrapMethod,
  type AuthPairingLink,
  type AuthScopes,
  type AuthSessionRole,
} from "@starter/contracts";
import { isValidDesktopBootstrapToken } from "@starter/shared/desktopBootstrapToken";
import * as Context from "effect/Context";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";
import * as AuthPairingLinks from "../persistence/AuthPairingLinks.ts";

export interface BootstrapGrant {
  readonly method: AuthBootstrapMethod;
  readonly role: AuthSessionRole;
  readonly scopes: AuthScopes;
  readonly subject: string;
  readonly label?: string;
}

export interface IssuedPairingCredential {
  readonly id: string;
  readonly credential: string;
  readonly label?: string;
  readonly scopes: AuthScopes;
  readonly expiresAt: DateTime.Utc;
}

export type PairingLinkChange =
  | { readonly type: "pairingLinkUpserted"; readonly pairingLink: AuthPairingLink }
  | { readonly type: "pairingLinkRemoved"; readonly id: string };

export class BootstrapCredentialInvalidError extends Schema.TaggedError<
  BootstrapCredentialInvalidError,
  { readonly brand: unique symbol }
>()("BootstrapCredentialInvalidError", {
  reason: Schema.Literals(["unknown", "expired", "unavailable"]),
}) {
  override get message(): string {
    return `Bootstrap credential rejected (${this.reason}).`;
  }
}

export class PairingGrantStoreError extends Schema.TaggedError<
  PairingGrantStoreError,
  { readonly brand: unique symbol }
>()("PairingGrantStoreError", { operation: Schema.String, cause: Schema.Defect() }) {
  override get message(): string {
    return `Pairing grant store failed to ${this.operation}.`;
  }
}

export interface PairingGrantStoreShape {
  readonly issueOneTimeToken: (input: {
    readonly role: AuthSessionRole;
    readonly scopes: AuthScopes;
    readonly subject: string;
    readonly label?: string;
    readonly ttl?: Duration.Duration;
    /** A dev server's startup link lasts {@link DEV_STARTUP_PAIRING_TTL} unless `ttl` is set. */
    readonly purpose?: "startup";
  }) => Effect.Effect<IssuedPairingCredential, PairingGrantStoreError>;
  readonly listActive: Effect.Effect<ReadonlyArray<AuthPairingLink>, PairingGrantStoreError>;
  /**
   * Changes made by this process; a `pair` command in another process is not observed. Subscribe
   * before reading a snapshot so no change falls between them.
   */
  readonly subscribeChanges: Effect.Effect<
    PubSub.Subscription<PairingLinkChange>,
    never,
    Scope.Scope
  >;
  readonly consume: (
    credential: string,
  ) => Effect.Effect<BootstrapGrant, BootstrapCredentialInvalidError | PairingGrantStoreError>;
}

export class PairingGrantStore extends Context.Service<PairingGrantStore, PairingGrantStoreShape>()(
  "@starter/server/auth/PairingGrantStore",
) {}

const DEFAULT_PAIRING_TOKEN_TTL = Duration.minutes(5);
// Dev servers restart often and print the link long before anyone opens it.
const DEV_STARTUP_PAIRING_TTL = Duration.hours(24);
const SEEDED_DESKTOP_TOKEN_TTL = Duration.hours(24);

// Unambiguous characters only: pairing codes are read aloud and typed on phones.
const PAIRING_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const PAIRING_CODE_LENGTH = 16;
// Bytes at or above this limit would bias the modulo, so they are drawn again.
const PAIRING_CODE_REJECTION_LIMIT =
  Math.floor(256 / PAIRING_CODE_ALPHABET.length) * PAIRING_CODE_ALPHABET.length;

const toPairingLink = (record: AuthPairingLinks.AuthPairingLinkRecord): AuthPairingLink => ({
  id: record.id,
  scopes: record.scopes,
  ...(record.label === null ? {} : { label: record.label }),
  createdAt: record.createdAt,
  expiresAt: record.expiresAt,
});

const storeError = (operation: string) => (cause: unknown) =>
  new PairingGrantStoreError({ operation, cause });

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const config = yield* ServerConfig.ServerConfig;
  const pairingLinks = yield* AuthPairingLinks.AuthPairingLinkRepository;
  const changes = yield* PubSub.unbounded<PairingLinkChange>();
  const mac = yield* Mac.Mac;

  const generatePairingCode = Effect.gen(function* () {
    let code = "";
    while (code.length < PAIRING_CODE_LENGTH) {
      for (const byte of yield* random.randomBytes(PAIRING_CODE_LENGTH)) {
        if (byte >= PAIRING_CODE_REJECTION_LIMIT) continue;
        code += PAIRING_CODE_ALPHABET[byte % PAIRING_CODE_ALPHABET.length];
        if (code.length === PAIRING_CODE_LENGTH) break;
      }
    }
    return code;
  }).pipe(Effect.mapError(storeError("generate a pairing code")));

  const desktopGrant: BootstrapGrant = {
    method: "desktop-bootstrap",
    role: "owner",
    scopes: ALL_AUTH_SCOPES,
    subject: "desktop-bootstrap",
  };
  // A desktop that passes no rotating secret trusts its one launch token for a bounded time.
  const seededDesktopToken =
    config.desktopBootstrapSecret === undefined && config.desktopBootstrapToken !== undefined
      ? {
          token: config.desktopBootstrapToken,
          expiresAt: DateTime.addDuration(yield* DateTime.now, SEEDED_DESKTOP_TOKEN_TTL),
        }
      : undefined;

  const issueOneTimeToken = Effect.fn("PairingGrantStore.issueOneTimeToken")(function* (
    input: Parameters<PairingGrantStoreShape["issueOneTimeToken"]>[0],
  ) {
    const id = yield* random.uuidV4().pipe(Effect.mapError(storeError("issue a pairing token")));
    const credential = yield* generatePairingCode;
    const createdAt = yield* DateTime.now;
    const ttl =
      input.ttl ??
      (input.purpose === "startup" && config.devUrl !== undefined
        ? DEV_STARTUP_PAIRING_TTL
        : DEFAULT_PAIRING_TOKEN_TTL);
    const expiresAt = DateTime.addDuration(createdAt, ttl);
    const record = {
      id,
      credential,
      method: "one-time-token" as const,
      role: input.role,
      subject: input.subject,
      scopes: input.scopes,
      label: input.label ?? null,
      createdAt,
      expiresAt,
    };
    yield* pairingLinks.create(record).pipe(Effect.mapError(storeError("issue a pairing token")));
    yield* PubSub.publish(changes, {
      type: "pairingLinkUpserted",
      pairingLink: toPairingLink({ ...record, consumedAt: null, revokedAt: null }),
    });
    return {
      id,
      credential,
      ...(input.label === undefined ? {} : { label: input.label }),
      scopes: input.scopes,
      expiresAt,
    } satisfies IssuedPairingCredential;
  });

  const listActive = Effect.gen(function* () {
    const now = yield* DateTime.now;
    const records = yield* pairingLinks
      .listActive(now)
      .pipe(Effect.mapError(storeError("list pairing links")));
    return records.map(toPairingLink);
  }).pipe(Effect.withSpan("PairingGrantStore.listActive"));

  const consume = Effect.fn("PairingGrantStore.consume")(function* (credential: string) {
    const now = yield* DateTime.now;
    if (
      config.desktopBootstrapSecret !== undefined &&
      (yield* isValidDesktopBootstrapToken(
        config.desktopBootstrapSecret,
        credential,
        now.epochMilliseconds,
      ).pipe(Effect.provideService(Mac.Mac, mac)))
    ) {
      return desktopGrant;
    }
    if (seededDesktopToken !== undefined && credential === seededDesktopToken.token) {
      if (DateTime.isLessThanOrEqualTo(seededDesktopToken.expiresAt, now)) {
        return yield* new BootstrapCredentialInvalidError({ reason: "expired" });
      }
      return desktopGrant;
    }

    // Pairing codes are case-insensitive, and people type them in groups such as XXXX-XXXX.
    const normalized = credential.replace(/[\s-]/g, "").toUpperCase();
    const consumed = yield* pairingLinks
      .consumeAvailable(normalized, now)
      .pipe(Effect.mapError(storeError("consume a pairing token")));
    if (Option.isSome(consumed)) {
      yield* PubSub.publish(changes, { type: "pairingLinkRemoved", id: consumed.value.id });
      const { label } = consumed.value;
      return {
        method: consumed.value.method,
        role: consumed.value.role,
        scopes: consumed.value.scopes,
        subject: consumed.value.subject,
        ...(label === null ? {} : { label }),
      } satisfies BootstrapGrant;
    }

    const existing = yield* pairingLinks
      .getByCredential(normalized)
      .pipe(Effect.mapError(storeError("look up a pairing token")));
    if (Option.isNone(existing)) {
      return yield* new BootstrapCredentialInvalidError({ reason: "unknown" });
    }
    return yield* new BootstrapCredentialInvalidError({
      reason:
        existing.value.consumedAt === null && existing.value.revokedAt === null
          ? "expired"
          : "unavailable",
    });
  });

  return PairingGrantStore.of({
    issueOneTimeToken,
    listActive,
    subscribeChanges: PubSub.subscribe(changes),
    consume,
  });
});

export const layer = Layer.effect(PairingGrantStore, make);
