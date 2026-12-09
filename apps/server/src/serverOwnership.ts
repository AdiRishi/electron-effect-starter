// @effect-diagnostics nodeBuiltinImport:off - The ownership lock is a native SQLite handle held for the server's lifetime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { SERVER_EXIT_CODE_STATE_DIR_OWNED } from "@starter/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";

import {
  clearPersistedServerRuntimeState,
  persistServerRuntimeState,
  readPersistedServerRuntimeState,
  type PersistedServerRuntimeState,
} from "./serverRuntimeState.ts";

const OWNERSHIP_LOCK_FILE = "server-owner.sqlite";

export class ServerAlreadyRunningError extends Schema.TaggedError<
  ServerAlreadyRunningError,
  { readonly brand: unique symbol }
>()("ServerAlreadyRunningError", { stateDir: Schema.String }) {
  // A distinct exit code lets supervisors stop restarting an already-owned server.
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_STATE_DIR_OWNED;

  override get message(): string {
    return `Another server already owns ${this.stateDir}. Stop that server or choose a separate base directory, then retry. ${OWNERSHIP_LOCK_FILE} is the ownership lock; do not delete it while a server is running.`;
  }
}

export class ServerOwnershipError extends Schema.TaggedError<
  ServerOwnershipError,
  { readonly brand: unique symbol }
>()("ServerOwnershipError", { stateDir: Schema.String, cause: Schema.Defect() }) {
  override get message(): string {
    return `Could not acquire server ownership of ${this.stateDir}.`;
  }
}

const isSqliteBusy = (cause: unknown) =>
  cause instanceof Error &&
  (("errcode" in cause && cause.errcode === 5) ||
    ("code" in cause && cause.code === "SQLITE_BUSY"));

const ownershipLockPath = (stateDir: string) => NodePath.join(stateDir, OWNERSHIP_LOCK_FILE);

/**
 * The lock is an exclusive transaction on the lock file, which never holds data and must never
 * be unlinked: the OS releases it when the process exits, even on SIGKILL, so a crashed owner
 * never blocks the next start.
 */
const openOwnershipLock = (stateDir: string) =>
  Effect.try({
    try: () => {
      const lockPath = ownershipLockPath(stateDir);
      NodeFS.mkdirSync(stateDir, { recursive: true });
      let before = NodeFS.statSync(lockPath, { bigint: true, throwIfNoEntry: false });
      if (before === undefined) {
        NodeFS.closeSync(NodeFS.openSync(lockPath, "a", 0o644));
        before = NodeFS.statSync(lockPath, { bigint: true });
      }
      const db = new NodeSqlite.DatabaseSync(lockPath);
      try {
        // A concurrent isServerOwnershipHeld probe holds a shared lock for a moment; wait it out.
        db.exec("PRAGMA busy_timeout = 250; BEGIN EXCLUSIVE;");
        const identity = NodeFS.statSync(lockPath, { bigint: true });
        return {
          db,
          identity,
          replacedDuringAcquire: before.dev !== identity.dev || before.ino !== identity.ino,
        };
      } catch (cause) {
        db.close();
        throw cause;
      }
    },
    catch: (cause) =>
      isSqliteBusy(cause)
        ? new ServerAlreadyRunningError({ stateDir })
        : new ServerOwnershipError({ stateDir, cause }),
  });

/** Whether a running server holds the lock. Read-only, so it never creates the lock file. */
export const isServerOwnershipHeld = (stateDir: string): boolean => {
  let db: NodeSqlite.DatabaseSync | undefined;
  try {
    db = new NodeSqlite.DatabaseSync(ownershipLockPath(stateDir), { readOnly: true, timeout: 0 });
    db.prepare("SELECT 1 FROM sqlite_schema").get();
    return false;
  } catch (cause) {
    return isSqliteBusy(cause);
  } finally {
    db?.close();
  }
};

/** Hold an exclusive lock on the state directory until the scope closes. */
export const acquireServerOwnership = Effect.fn("acquireServerOwnership")(function* (input: {
  readonly stateDir: string;
  readonly runtimeStatePath: string;
}) {
  const { stateDir, runtimeStatePath } = input;
  const random = yield* SecureRandom.SecureRandom;
  const ownerId = yield* random
    .uuidV4()
    .pipe(Effect.mapError((cause) => new ServerOwnershipError({ stateDir, cause })));
  const lockPath = ownershipLockPath(stateDir);
  const lock = yield* Effect.acquireRelease(openOwnershipLock(stateDir), ({ db }) =>
    readPersistedServerRuntimeState(runtimeStatePath).pipe(
      Effect.flatMap((state) =>
        Option.isSome(state) && state.value.ownerId === ownerId
          ? clearPersistedServerRuntimeState(runtimeStatePath)
          : Effect.void,
      ),
      Effect.ensuring(Effect.sync(() => db.close())),
    ),
  );

  yield* Effect.gen(function* () {
    let lost = lock.replacedDuringAcquire;
    let statWarningLogged = false;
    while (!lost) {
      yield* Effect.sleep("5 seconds");
      // Closing another descriptor for this inode releases SQLite's POSIX locks, so stat by path
      // only. Off the event loop: a synchronous stat freezes the server until the volume answers.
      const current = yield* Effect.promise(() =>
        NodeFS.promises.stat(lockPath, { bigint: true }).catch((cause: unknown) => {
          const code = cause instanceof Error && "code" in cause ? String(cause.code) : "unknown";
          // ENOTDIR: a file replaced the state directory, so the lock is gone too.
          return code === "ENOENT" || code === "ENOTDIR" ? undefined : code;
        }),
      );
      if (typeof current === "string") {
        if (!statWarningLogged) {
          yield* Effect.logWarning(
            `Cannot check server ownership lock at ${lockPath} (${current}).`,
          );
          statWarningLogged = true;
        }
        continue;
      }
      statWarningLogged = false;
      lost =
        current === undefined ||
        current.dev !== lock.identity.dev ||
        current.ino !== lock.identity.ino;
    }
    yield* Effect.logError(
      `Server ownership lock at ${lockPath} was deleted or replaced. Another server may now share this state directory. Stop any other server using it, then restart this server.`,
    );
  }).pipe(Effect.forkScoped);

  return {
    publish: (state: PersistedServerRuntimeState) =>
      persistServerRuntimeState({ path: runtimeStatePath, state: { ...state, ownerId } }),
  };
});
