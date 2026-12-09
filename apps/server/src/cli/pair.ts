import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { AuthScope } from "@starter/contracts";
import { DEFAULT_SIGNAL_EXPORT } from "@starter/shared/observability";
import * as OtelEnvironment from "@starter/shared/otelEnvironment";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import { Command, Flag, GlobalFlag } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import { DEFAULT_CLIENT_SCOPES, pairingLinkRole, pairingUrl } from "../auth/EnvironmentAuth.ts";
import * as PairingGrantStore from "../auth/PairingGrantStore.ts";
import * as ServerConfig from "../config.ts";
import * as AuthPairingLinks from "../persistence/AuthPairingLinks.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { isProcessAlive, readPersistedServerRuntimeState } from "../serverRuntimeState.ts";
import { baseDirFlag, devUrlFlag, resolveStateLocation } from "./config.ts";

const ttlFlag = Flag.String("ttl").pipe(
  Flag.withSchema(Schema.DurationFromString),
  Flag.withDescription(
    "How long the link stays valid, such as `10 minutes`. Defaults to 5 minutes.",
  ),
  Flag.optional,
);

const scopeFlag = Flag.Literals("scope", AuthScope.literals).pipe(
  Flag.withDescription(
    `Scope to grant. Repeat for several; replaces the default set: ${DEFAULT_CLIENT_SCOPES.join(", ")}. Granting auth:manage makes the link an owner link.`,
  ),
  Flag.atLeast(0),
  Flag.map((scopes) => [...new Set(scopes.length > 0 ? scopes : DEFAULT_CLIENT_SCOPES)]),
);

const labelFlag = Flag.String("label").pipe(
  Flag.withDescription("Label shown in the server's list of pairing links."),
  Flag.optional,
);

export const pairCommand = Command.make("pair", {
  baseDir: baseDirFlag,
  devUrl: devUrlFlag,
  ttl: ttlFlag,
  scopes: scopeFlag,
  label: labelFlag,
}).pipe(
  Command.withDescription("Print a one-time pairing link for the server running on this machine."),
  Command.withHandler(
    Effect.fnUntraced(function* (flags) {
      const logLevel = Option.getOrElse(yield* GlobalFlag.LogLevel, () => "Warn" as const);
      const location = yield* resolveStateLocation(flags);
      const paths = yield* ServerConfig.deriveServerPaths(location.stateDir);
      const runtime = Option.filter(
        yield* readPersistedServerRuntimeState(paths.serverRuntimeStatePath),
        (state) => isProcessAlive(state.pid),
      );
      if (Option.isNone(runtime)) {
        return yield* new CliError.UserError({
          cause: `No server is running for ${location.stateDir}. Start the app or the server, then run this command again.`,
        });
      }

      const config = ServerConfig.ServerConfig.of({
        logLevel,
        traceMinLevel: "Info",
        traceTimingEnabled: false,
        traceBatchWindowMs: 1_000,
        traceMaxBytes: 10 * 1024 * 1024,
        traceMaxFiles: 10,
        otlpTracesUrl: undefined,
        otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
        otelEnvironment: OtelEnvironment.none,
        mode: "web",
        port: runtime.value.port,
        host: runtime.value.host || undefined,
        ...paths,
        staticDir: undefined,
        devUrl: location.devUrl,
        devAllowedOrigins: [],
        noBrowser: true,
        startupPresentation: "headless",
        desktopBootstrapSecret: undefined,
        desktopReadinessSecret: undefined,
        controlFd: undefined,
        logWebSocketEvents: false,
      });

      const issued = yield* PairingGrantStore.PairingGrantStore.use((store) =>
        store.issueOneTimeToken({
          role: pairingLinkRole(flags.scopes),
          scopes: flags.scopes,
          subject: "cli-pairing",
          label: Option.getOrElse(flags.label, () => "starter pair"),
          ...(Option.isSome(flags.ttl) ? { ttl: flags.ttl.value } : {}),
        }),
      ).pipe(
        Effect.provide(
          PairingGrantStore.layer.pipe(
            Layer.provide(AuthPairingLinks.layer),
            Layer.provide(Sqlite.layerCliConfig),
            Layer.provide(NodeCrypto.layer),
            Layer.provide(ServerConfig.layer(config)),
          ),
        ),
        Effect.provideService(References.MinimumLogLevel, logLevel),
      );

      // A dev server is reached through the Vite origin, which proxies the backend.
      const baseUrl = runtime.value.devUrl ?? runtime.value.origin;
      yield* Console.log(
        [
          `Pairing URL: ${pairingUrl(baseUrl, issued.credential)}`,
          `Token: ${issued.credential}`,
          `Scopes: ${issued.scopes.join(", ")}`,
          `Expires: ${DateTime.formatIso(issued.expiresAt)}`,
        ].join("\n"),
      );
    }),
  ),
);
