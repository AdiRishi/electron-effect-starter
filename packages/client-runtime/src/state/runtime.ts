import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type * as Reactivity from "effect/reactivity/Reactivity";
import * as RpcClientError from "effect/rpc/RpcClientError";

import { AVAILABLE_CONNECTION_STATE, type SupervisorConnectionState } from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import {
  EnvironmentRpcClient,
  type EnvironmentRpcInput,
  type EnvironmentRpcSuccess,
  type EnvironmentUnaryRpcTag,
} from "../rpc/client.ts";

export type ClientRuntimeServices =
  | EnvironmentSupervisor.EnvironmentSupervisor
  | EnvironmentRpcClient;

export interface ClientRuntimeContext<E = never> {
  readonly runtime: Atom.AtomRuntime<ClientRuntimeServices, E>;
  /** The supervisor's state. Mounting it keeps the runtime, and so the connection, alive. */
  readonly connectionStateAtom: Atom.Atom<SupervisorConnectionState>;
}

export function makeClientRuntimeContext<E>(
  layer: Layer.Layer<ClientRuntimeServices, E, AtomRegistry.AtomRegistry | Reactivity.Reactivity>,
): ClientRuntimeContext<E> {
  const runtime = Atom.runtime(layer);
  const stateResult = runtime.atom(
    Stream.unwrap(
      EnvironmentSupervisor.EnvironmentSupervisor.pipe(
        Effect.map((supervisor) => SubscriptionRef.changes(supervisor.state)),
      ),
    ),
  );
  const connectionStateAtom = Atom.make((get) =>
    AsyncResult.getOrElse(get(stateResult), () => AVAILABLE_CONNECTION_STATE),
  ).pipe(Atom.keepAlive, Atom.withLabel("client-runtime:connection-state"));
  return { runtime, connectionStateAtom };
}

/**
 * Runs a request per write. It fails while disconnected and is never replayed.
 * A request its session's close cut short fails with an `RpcClientError`, so the
 * server may or may not have applied it. `reply` turns the server's answer into the
 * command's result, and can record it in other atoms before the command resolves.
 * Calling a command again while it is in flight interrupts the first call on the
 * client only, so a caller that needs each result waits for one before the next.
 */
export function createRpcCommand<E, Tag extends EnvironmentUnaryRpcTag, A>(
  context: ClientRuntimeContext<E>,
  tag: Tag,
  reply: (value: EnvironmentRpcSuccess<Tag>, get: Atom.FnContext) => A,
) {
  return context.runtime
    .fn((input: EnvironmentRpcInput<Tag>, get) =>
      EnvironmentRpcClient.pipe(
        Effect.flatMap((rpc) => rpc.request(tag, input)),
        // Closing the session interrupts the request, which can beat the protocol error.
        Effect.catchCauseIf(Cause.hasInterruptsOnly, (cause) =>
          Effect.fail(
            new RpcClientError.RpcClientError({
              reason: new RpcClientError.RpcClientDefect({
                message: "The session closed before the request was answered.",
                cause,
              }),
            }),
          ),
        ),
        Effect.map((value) => reply(value, get)),
      ),
    )
    .pipe(Atom.withLabel(`client-runtime:command:${tag}`));
}
