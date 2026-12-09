import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";

export class SecretStoreError extends Schema.TaggedError<
  SecretStoreError,
  { readonly brand: unique symbol }
>()("SecretStoreError", {
  operation: Schema.Literals(["secure", "read", "repair", "create", "generate"]),
  secret: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to ${this.operation} server secret ${this.secret}.`;
  }
}

export interface ServerSecretStoreShape {
  /** Reads the secret, or creates it from `bytes` random bytes when it does not exist yet. */
  readonly getOrCreateRandom: (
    name: string,
    bytes: number,
  ) => Effect.Effect<Uint8Array, SecretStoreError>;
}

export class ServerSecretStore extends Context.Service<ServerSecretStore, ServerSecretStoreShape>()(
  "@starter/server/auth/ServerSecretStore",
) {}

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { secretsDir } = yield* ServerConfig.ServerConfig;

  yield* fs.makeDirectory(secretsDir, { recursive: true });
  yield* fs
    .chmod(secretsDir, 0o700)
    .pipe(
      Effect.mapError(
        (cause) => new SecretStoreError({ operation: "secure", secret: secretsDir, cause }),
      ),
    );

  const secretPath = (name: string) => path.join(secretsDir, `${name}.bin`);
  const emptySecretRepair = yield* Semaphore.make(1);
  const isMissingOrNonEmpty = (secret: Option.Option<Uint8Array>) =>
    Option.isNone(secret) || secret.value.byteLength > 0;

  const get = Effect.fn("ServerSecretStore.get")(function* (name: string) {
    return yield* fs.readFile(secretPath(name)).pipe(
      Effect.asSome,
      Effect.catch((cause) =>
        cause.reason._tag === "NotFound"
          ? Effect.succeedNone
          : Effect.fail(new SecretStoreError({ operation: "read", secret: name, cause })),
      ),
    );
  });

  // `link` publishes the fully written temp file under the final name, or fails with
  // AlreadyExists, so a concurrent reader never sees a partially written secret.
  const create = Effect.fn("ServerSecretStore.create")(function* (name: string, value: Uint8Array) {
    const target = secretPath(name);
    const suffix = yield* random
      .uuidV4()
      .pipe(
        Effect.mapError(
          (cause) => new SecretStoreError({ operation: "create", secret: name, cause }),
        ),
      );
    const tempPath = `${target}.${suffix}.tmp`;
    return yield* Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fs.open(tempPath, { flag: "wx", mode: 0o600 });
          yield* file.writeAll(value);
          yield* file.sync;
        }),
      );
      yield* fs.link(tempPath, target);
      return true;
    }).pipe(
      Effect.catch((cause) =>
        cause._tag === "PlatformError" && cause.reason._tag === "AlreadyExists"
          ? Effect.succeed(false)
          : Effect.fail(new SecretStoreError({ operation: "create", secret: name, cause })),
      ),
      Effect.ensuring(fs.remove(tempPath).pipe(Effect.ignore)),
    );
  });

  const remove = (name: string) =>
    fs
      .remove(secretPath(name))
      .pipe(
        Effect.mapError(
          (cause) => new SecretStoreError({ operation: "repair", secret: name, cause }),
        ),
      );

  // A truncated secret file, such as one cut short by a power loss or emptied by hand, would make
  // an empty HMAC key. Re-read under the permit, and keep it until an interrupted removal settles, so
  // a caller that saw the empty file cannot remove a key another caller created.
  const getUsable = (name: string) =>
    get(name).pipe(
      Effect.filterOrElse(isMissingOrNonEmpty, () =>
        emptySecretRepair.withPermits(1)(
          get(name).pipe(
            Effect.filterOrElse(isMissingOrNonEmpty, () =>
              remove(name).pipe(Effect.as(Option.none<Uint8Array>())),
            ),
            Effect.uninterruptible,
          ),
        ),
      ),
    );

  const getOrCreateRandom = Effect.fn("ServerSecretStore.getOrCreateRandom")(function* (
    name: string,
    bytes: number,
  ) {
    const existing = yield* getUsable(name);
    if (Option.isSome(existing)) return existing.value;
    const generated = yield* random
      .randomBytes(bytes)
      .pipe(
        Effect.mapError(
          (cause) => new SecretStoreError({ operation: "generate", secret: name, cause }),
        ),
      );
    if (yield* create(name, generated)) return generated;
    // Another process created it first; use theirs.
    const winner = yield* getUsable(name);
    if (Option.isSome(winner)) return winner.value;
    return yield* new SecretStoreError({
      operation: "read",
      secret: name,
      cause: new Error("The secret disappeared after a concurrent create."),
    });
  });

  return ServerSecretStore.of({ getOrCreateRandom });
});

export const layer = Layer.effect(ServerSecretStore, make);
