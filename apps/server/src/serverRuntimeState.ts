import { DesktopServerRuntimeState } from "@starter/contracts";
import { formatHostForUrl, isWildcardHost } from "@starter/shared/hostClassification";
import { writeFileStringAtomically } from "@starter/shared/atomicWrite";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import packageJson from "../package.json" with { type: "json" };
import type { ServerConfigShape } from "./config.ts";

/** The desktop contract plus the owner id that lets a server clear only its own record. */
export const PersistedServerRuntimeState = Schema.Struct({
  ...DesktopServerRuntimeState.fields,
  ownerId: Schema.optionalKey(Schema.String),
});
export type PersistedServerRuntimeState = typeof PersistedServerRuntimeState.Type;

export class ServerRuntimeStateError extends Schema.TaggedError<
  ServerRuntimeStateError,
  { readonly brand: unique symbol }
>()("ServerRuntimeStateError", {
  operation: Schema.Literals(["persist", "read", "decode", "clear"]),
  statePath: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to ${this.operation} server runtime state at ${this.statePath}.`;
  }
}

const decodePersistedServerRuntimeState = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PersistedServerRuntimeState),
);
const encodePersistedServerRuntimeState = Schema.encodeEffect(
  Schema.fromJsonString(PersistedServerRuntimeState),
);

const normalizeHost = (host: string): string =>
  host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;

// `localhost` can resolve to the other address family, where this server is not listening.
const loopbackAddressFor = (host: string | undefined): string =>
  host !== undefined && normalizeHost(host) === "::" ? "::1" : "127.0.0.1";

/** The origin a browser on this machine uses to reach a server bound to `host`. */
export const resolveLocalOrigin = (host: string | undefined, port: number): string =>
  `http://${formatHostForUrl(host && !isWildcardHost(host) ? normalizeHost(host) : loopbackAddressFor(host))}:${port}`;

export const makePersistedServerRuntimeState = (input: {
  readonly config: Pick<ServerConfigShape, "host" | "devUrl">;
  readonly port: number;
}): Effect.Effect<PersistedServerRuntimeState> =>
  Effect.map(DateTime.now, (now) => ({
    version: 1 as const,
    pid: process.pid,
    host: input.config.host ?? "",
    port: input.port,
    origin: resolveLocalOrigin(input.config.host, input.port),
    ...(input.config.devUrl ? { devUrl: input.config.devUrl.toString() } : {}),
    startedAt: DateTime.formatIso(now),
    serverVersion: packageJson.version,
  }));

export const persistServerRuntimeState = Effect.fn("serverRuntimeState.persist")(function* (input: {
  readonly path: string;
  readonly state: PersistedServerRuntimeState;
}) {
  const contents = yield* encodePersistedServerRuntimeState(input.state).pipe(Effect.orDie);
  yield* writeFileStringAtomically({ filePath: input.path, contents: `${contents}\n` }).pipe(
    Effect.mapError(
      (cause) =>
        new ServerRuntimeStateError({ operation: "persist", statePath: input.path, cause }),
    ),
  );
});

export const clearPersistedServerRuntimeState = Effect.fn("serverRuntimeState.clear")(function* (
  path: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs
    .remove(path, { force: true })
    .pipe(
      Effect.catch((cause) =>
        Effect.logWarning(`Failed to clear server runtime state at ${path}.`, { cause }),
      ),
    );
});

/** Signal 0 only probes existence; EPERM still means alive. */
export const isProcessAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

export const readPersistedServerRuntimeState = Effect.fn("serverRuntimeState.read")(
  function* (path: string) {
    const fs = yield* FileSystem.FileSystem;
    const raw = yield* fs.readFileString(path).pipe(
      Effect.asSome,
      Effect.catch((cause) =>
        cause.reason._tag === "NotFound"
          ? Effect.succeedNone
          : Effect.fail(new ServerRuntimeStateError({ operation: "read", statePath: path, cause })),
      ),
    );
    const trimmed = Option.getOrElse(raw, () => "").trim();
    if (trimmed.length === 0) return Option.none<PersistedServerRuntimeState>();
    return yield* decodePersistedServerRuntimeState(trimmed).pipe(
      Effect.asSome,
      Effect.mapError(
        (cause) => new ServerRuntimeStateError({ operation: "decode", statePath: path, cause }),
      ),
    );
  },
  Effect.catchTags({
    ServerRuntimeStateError: (error) =>
      Effect.logWarning(error.message, { cause: error }).pipe(
        Effect.as(Option.none<PersistedServerRuntimeState>()),
      ),
  }),
);
