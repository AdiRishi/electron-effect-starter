// @effect-diagnostics nodeBuiltinImport:off -- Creates the node:http server and writes the desktop control fd.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentHttpApi } from "@starter/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as EnvironmentAuthPolicy from "./auth/EnvironmentAuthPolicy.ts";
import * as AuthHttp from "./auth/http.ts";
import * as PairingGrantStore from "./auth/PairingGrantStore.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import * as ServerConfig from "./config.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as ServerHttp from "./http.ts";
import {
  guardHttpResponseWriteErrors,
  keepIdleConnections,
  rejectRequestsUntilServing,
} from "./httpResponseErrorGuard.ts";
import * as NotesService from "./notes/NotesService.ts";
import * as Observability from "./observability/Observability.ts";
import * as AuthPairingLinks from "./persistence/AuthPairingLinks.ts";
import * as AuthSessions from "./persistence/AuthSessions.ts";
import * as DatabaseMigrationProgress from "./persistence/DatabaseMigrationProgress.ts";
import * as NotesRepository from "./persistence/Notes.ts";
import * as Sqlite from "./persistence/Sqlite.ts";
import * as ServerActivation from "./serverActivation.ts";
import * as ServerOwnership from "./serverOwnership.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import { makePersistedServerRuntimeState } from "./serverRuntimeState.ts";
import * as Ws from "./ws.ts";

export class ServerControlChannelError extends Schema.TaggedError<
  ServerControlChannelError,
  { readonly brand: unique symbol }
>()("ServerControlChannelError", { fd: Schema.Number, cause: Schema.Defect() }) {}

// The desktop reads JSON lines; one line under PIPE_BUF never arrives split.
const SERVER_READY_LINE = '{"type":"serverReady"}\n';

const announceServerReady = (fd: number) =>
  Effect.callback<void, ServerControlChannelError>((resume) => {
    NodeFS.write(fd, SERVER_READY_LINE, (cause) =>
      resume(cause ? Effect.fail(new ServerControlChannelError({ fd, cause })) : Effect.void),
    );
  });

const layerHttpServer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const migrationProgress = yield* DatabaseMigrationProgress.DatabaseMigrationProgress;
    return NodeHttpServer.layer(
      () =>
        rejectRequestsUntilServing(
          keepIdleConnections(guardHttpResponseWriteErrors(NodeHttp.createServer())),
          () => Ref.getUnsafe(migrationProgress.current),
        ),
      {
        host: config.host,
        port: config.port,
        // WebSocket scope finalizers already close connections gracefully.
        gracefulShutdownTimeout: 0,
        // Context takeover stays on (the ws default), so frames share one compression window and
        // small frames compress well too.
        websocket: { perMessageDeflate: true },
      },
    );
  }),
);

const layerRepositories = Layer.mergeAll(
  AuthSessions.layer,
  AuthPairingLinks.layer,
  NotesRepository.layer,
).pipe(Layer.provideMerge(Sqlite.layerConfig));

export const layerAuth = EnvironmentAuth.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(SessionStore.layer, PairingGrantStore.layer)),
  Layer.provideMerge(Layer.mergeAll(EnvironmentAuthPolicy.layer, ServerSecretStore.layer)),
  Layer.provideMerge(ServerEnvironment.layer),
);

const layerDomain = Layer.mergeAll(layerAuth, NotesService.layer).pipe(
  Layer.provideMerge(layerRepositories),
);

const layerRoutes = Layer.mergeAll(
  HttpApiBuilder.layer(EnvironmentHttpApi).pipe(
    Layer.provide(AuthHttp.layer),
    Layer.provide(AuthHttp.layerMetadata),
    Layer.provide(AuthHttp.layerAuthenticatedAuth),
    Layer.provide(ServerHttp.layerApiBodyLimit),
  ),
  ServerHttp.layerDesktopReadinessProofRoute,
  Ws.layer,
  ServerHttp.layerStaticAndDevRoute,
).pipe(
  Layer.provide(ServerHttp.layerBrowserApiCors),
  Layer.provide(ServerHttp.layerHttpCompression),
);

export const layerServer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    // Before anything opens the database: one server per state directory.
    const ownership = yield* ServerOwnership.acquireServerOwnership({
      stateDir: config.stateDir,
      runtimeStatePath: config.serverRuntimeStatePath,
    });
    const activation = yield* Deferred.make<void>();

    const layerServing = Layer.effectDiscard(
      ServerRuntimeStartup.ServerRuntimeStartup.use((startup) => startup.markServing),
    ).pipe(
      Layer.provide(HttpRouter.serve(layerRoutes, { disableLogger: !config.logWebSocketEvents })),
    );

    const layerRuntimeState = Layer.effectDiscard(
      ServerActivation.forkParked(
        Effect.gen(function* () {
          const { address } = yield* HttpServer.HttpServer;
          if (!("port" in address)) return;
          const state = yield* makePersistedServerRuntimeState({ config, port: address.port });
          yield* ownership
            .publish(state)
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to persist server runtime state", { cause }),
              ),
            );
        }),
      ),
    );

    const controlFd = config.controlFd;
    const layerControlChannel =
      controlFd === undefined
        ? Layer.empty
        : Layer.effectDiscard(
            ServerRuntimeStartup.ServerRuntimeStartup.use((startup) => startup.awaitReady).pipe(
              Effect.andThen(announceServerReady(controlFd)),
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to announce readiness on the control channel", {
                  cause,
                }),
              ),
              Effect.forkScoped,
            ),
          );

    const layerStartup = ServerRuntimeStartup.layer({
      activate: Deferred.succeed(activation, undefined).pipe(Effect.asVoid),
      abort: (error) => Deferred.die(activation, error).pipe(Effect.asVoid),
    });

    return Layer.mergeAll(layerServing, layerRuntimeState, layerControlChannel).pipe(
      Layer.provideMerge(layerStartup),
      Layer.provideMerge(layerDomain),
      Layer.provide(Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation))),
      // Built before the database so requests during migration get a 503 with progress.
      Layer.provideMerge(layerHttpServer),
      Layer.provide(DatabaseMigrationProgress.layer),
    );
  }),
).pipe(
  Layer.provide(Observability.layer),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
);

export const runServer = Layer.launch(layerServer);
