import { type ServerConfig, WS_METHODS } from "@starter/contracts";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type * as Reactivity from "effect/reactivity/Reactivity";

import { AVAILABLE_CONNECTION_STATE, type SupervisorConnectionState } from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import {
  EnvironmentRpcClient,
  type EnvironmentRpcInput,
  type EnvironmentStreamRpcTag,
  type EnvironmentUnaryRpcTag,
} from "../rpc/client.ts";

export type ClientRuntimeServices =
  | EnvironmentSupervisor.EnvironmentSupervisor
  | EnvironmentRpcClient;

export interface ClientRuntimeContext<E = never> {
  readonly runtime: Atom.AtomRuntime<ClientRuntimeServices, E>;
  /** The supervisor's state. Mounting it keeps the runtime, and so the connection, alive. */
  readonly connectionStateAtom: Atom.Atom<SupervisorConnectionState>;
  /** Advances once per new session, so atoms that read it refetch after a reconnect. */
  readonly sessionGenerationAtom: Atom.Atom<number>;
  readonly serverConfigAtom: Atom.Atom<AsyncResult.AsyncResult<ServerConfig, unknown>>;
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
  const sessionGenerationAtom = Atom.make((get) => get(connectionStateAtom).generation).pipe(
    Atom.withLabel("client-runtime:session-generation"),
  );
  const serverConfigAtom = runtime
    .atom(
      Stream.unwrap(
        EnvironmentRpcClient.pipe(
          Effect.map((rpc) =>
            rpc
              .subscribe(WS_METHODS.subscribeServerConfig, {})
              .pipe(Stream.map((event) => event.config)),
          ),
        ),
      ),
    )
    .pipe(Atom.withLabel("client-runtime:server-config"));
  return { runtime, connectionStateAtom, sessionGenerationAtom, serverConfigAtom };
}

const awaitLiveSession = EnvironmentSupervisor.EnvironmentSupervisor.pipe(
  Effect.flatMap((supervisor) =>
    SubscriptionRef.changes(supervisor.session).pipe(Stream.filter(Option.isSome), Stream.runHead),
  ),
  Effect.flatMap(
    Option.match({
      // `changes` never ends, so the head is always present.
      onNone: () => Effect.never,
      onSome: (session) => Effect.succeed(session.value),
    }),
  ),
);

/**
 * Answers one request, waiting for a live session first, and asks again on
 * every new session so a reconnect never leaves the last session's answer.
 */
export function createRpcQueryAtom<E, Tag extends EnvironmentUnaryRpcTag>(
  context: ClientRuntimeContext<E>,
  tag: Tag,
  input: EnvironmentRpcInput<Tag>,
) {
  return context.runtime
    .atom((get) => {
      get(context.sessionGenerationAtom);
      return Effect.gen(function* () {
        const session = yield* awaitLiveSession;
        const rpc = yield* EnvironmentRpcClient;
        return yield* rpc.requestInSession(session, tag, input);
      });
    })
    .pipe(Atom.withLabel(`client-runtime:query:${tag}`));
}

/** Follows a stream across sessions; see `EnvironmentRpcClient.subscribe`. */
export function createRpcSubscriptionAtom<E, Tag extends EnvironmentStreamRpcTag>(
  context: ClientRuntimeContext<E>,
  tag: Tag,
  input: EnvironmentRpcInput<Tag>,
) {
  return context.runtime
    .atom(Stream.unwrap(EnvironmentRpcClient.pipe(Effect.map((rpc) => rpc.subscribe(tag, input)))))
    .pipe(Atom.withLabel(`client-runtime:subscription:${tag}`));
}

/** Runs a request per write. It fails while disconnected and is never replayed. */
export function createRpcCommand<E, Tag extends EnvironmentUnaryRpcTag>(
  context: ClientRuntimeContext<E>,
  tag: Tag,
) {
  return context.runtime
    .fn((input: EnvironmentRpcInput<Tag>) =>
      EnvironmentRpcClient.pipe(Effect.flatMap((rpc) => rpc.request(tag, input))),
    )
    .pipe(Atom.withLabel(`client-runtime:command:${tag}`));
}
