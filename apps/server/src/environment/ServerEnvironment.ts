import {
  EnvironmentId,
  STARTER_PROTOCOL_VERSION,
  type ExecutionEnvironmentDescriptor,
} from "@starter/contracts";
import * as HostProcess from "@starter/shared/HostProcess";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";

class ServerEnvironmentIdError extends Schema.TaggedError<
  ServerEnvironmentIdError,
  { readonly brand: unique symbol }
>()("ServerEnvironmentIdError", { environmentIdPath: Schema.String, cause: Schema.Defect() }) {
  override get message(): string {
    return `Could not read or create the server environment ID at ${this.environmentIdPath}.`;
  }
}

export interface ServerEnvironmentShape {
  readonly environmentId: EnvironmentId;
  readonly descriptor: ExecutionEnvironmentDescriptor;
}

export class ServerEnvironment extends Context.Service<ServerEnvironment, ServerEnvironmentShape>()(
  "@starter/server/environment/ServerEnvironment",
) {}

const platformOs = (platform: NodeJS.Platform): ExecutionEnvironmentDescriptor["platform"]["os"] =>
  platform === "darwin" || platform === "linux"
    ? platform
    : platform === "win32"
      ? "windows"
      : "unknown";

const platformArch = (
  architecture: NodeJS.Architecture,
): ExecutionEnvironmentDescriptor["platform"]["arch"] =>
  architecture === "arm64" || architecture === "x64" ? architecture : "other";

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);

const readOrCreateEnvironmentId = Effect.fn("ServerEnvironment.readOrCreateEnvironmentId")(
  function* (environmentIdPath: string, stateDir: string) {
    const fs = yield* FileSystem.FileSystem;
    const random = yield* SecureRandom.SecureRandom;
    const fail = (cause: unknown) => new ServerEnvironmentIdError({ environmentIdPath, cause });
    const read = fs.readFileString(environmentIdPath).pipe(
      Effect.map((raw) => decodeEnvironmentId(raw)),
      Effect.catchIf(
        (cause) => cause.reason._tag === "NotFound",
        () => Effect.succeedNone,
      ),
      Effect.mapError(fail),
    );
    const persist = Effect.fn("ServerEnvironment.persistEnvironmentId")(
      function* (value: string, mode: "create" | "recover") {
        const destinationPath =
          mode === "recover" ? `${environmentIdPath}.recovery` : environmentIdPath;
        const tempPath = yield* fs.makeTempFileScoped({
          directory: stateDir,
          prefix: ".environment-id-",
        });
        yield* fs.writeFileString(tempPath, `${value}\n`);
        // Publish the completed file without replacing an ID another process created first.
        yield* fs.link(tempPath, destinationPath).pipe(
          Effect.catchIf(
            (cause) => cause.reason._tag === "AlreadyExists",
            () => Effect.void,
          ),
        );
        if (mode === "recover") {
          // Keep the recovery ID so delayed initializers also publish the same winner.
          yield* fs.remove(tempPath);
          yield* fs.copyFile(destinationPath, tempPath);
          yield* fs.rename(tempPath, environmentIdPath);
        }
      },
      Effect.scoped,
      Effect.mapError(fail),
    );
    const persisted = yield* read;
    if (Option.isSome(persisted)) return persisted.value;

    const generated = yield* random.uuidV4().pipe(Effect.mapError(fail));
    yield* persist(generated, "create");
    let winner = yield* read;
    if (Option.isNone(winner)) {
      yield* persist(generated, "recover");
      winner = yield* read;
    }
    if (Option.isSome(winner)) return winner.value;
    return yield* fail("The environment ID file is empty or invalid.");
  },
);

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const environmentId = yield* readOrCreateEnvironmentId(config.environmentIdPath, config.stateDir);
  const hostname = (yield* HostProcess.Hostname).trim();
  return ServerEnvironment.of({
    environmentId,
    descriptor: {
      environmentId,
      label: hostname.length > 0 ? hostname : "Local environment",
      platform: {
        os: platformOs(yield* HostProcess.Platform),
        arch: platformArch(yield* HostProcess.Architecture),
      },
      serverVersion: packageJson.version,
      protocolVersion: STARTER_PROTOCOL_VERSION,
    },
  });
});

export const layer = Layer.effect(ServerEnvironment, make);
