import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import { fetchEnvironmentDescriptor } from "../environment/descriptor.ts";
import * as RpcSession from "../rpc/session.ts";
import type {
  ConnectionAttemptError,
  ConnectionStage,
  PreparedConnection,
  PrimaryConnectionTarget,
} from "./model.ts";
import * as ConnectionResolver from "./resolver.ts";

export type ConnectionDriverProgress =
  | { readonly stage: "preparing" }
  | {
      readonly stage: Exclude<ConnectionStage, "preparing">;
      readonly prepared: PreparedConnection;
      readonly session?: RpcSession.RpcSession;
    };

export interface ConnectionLease {
  readonly prepared: PreparedConnection;
  readonly session: RpcSession.RpcSession;
}

/** "answered" when the expected server replied to a fresh request; "silent" otherwise. */
export type HostCheck = "answered" | "silent";

const HOST_CHECK_TIMEOUT_MS = 2_500;

export class ConnectionDriver extends Context.Service<
  ConnectionDriver,
  {
    readonly connect: (
      target: PrimaryConnectionTarget,
      reportProgress: (progress: ConnectionDriverProgress) => Effect.Effect<void>,
    ) => Effect.Effect<ConnectionLease, ConnectionAttemptError, Scope.Scope>;
    /** Asks the host behind a live session to answer a fresh request on the session's own origin. */
    readonly checkHost: (prepared: PreparedConnection) => Effect.Effect<HostCheck>;
  }
>()("@starter/client-runtime/connection/driver/ConnectionDriver") {}

const make = Effect.gen(function* () {
  const resolver = yield* ConnectionResolver.ConnectionResolver;
  const sessions = yield* RpcSession.RpcSessionFactory;
  const httpClient = yield* HttpClient.HttpClient;

  // The descriptor is public, so the check sends no credential.
  const checkHost = Effect.fn("ConnectionDriver.checkHost")(
    function* (prepared: PreparedConnection) {
      const descriptor = yield* fetchEnvironmentDescriptor({
        httpBaseUrl: prepared.httpBaseUrl,
        timeoutMs: HOST_CHECK_TIMEOUT_MS,
      }).pipe(Effect.option);
      return Option.exists(descriptor, (value) => value.environmentId === prepared.environmentId)
        ? ("answered" as const)
        : ("silent" as const);
    },
    // A cached descriptor would answer for a host that cannot be reached.
    Effect.provideService(FetchHttpClient.RequestInit, { cache: "no-store", credentials: "omit" }),
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );

  const connect = Effect.fn("ConnectionDriver.connect")(function* (
    target: PrimaryConnectionTarget,
    reportProgress: (progress: ConnectionDriverProgress) => Effect.Effect<void>,
  ) {
    yield* reportProgress({ stage: "preparing" });
    const prepared = yield* resolver.prepare(target);
    yield* reportProgress({ stage: "opening", prepared });
    const session = yield* sessions.connect(prepared);
    yield* reportProgress({ stage: "synchronizing", prepared, session });
    yield* session.ready;
    return { prepared, session } satisfies ConnectionLease;
  });

  return ConnectionDriver.of({ connect, checkHost });
});

export const layer = Layer.effect(ConnectionDriver, make);
