import type { ServerLifecycleStreamEvent } from "@starter/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";

type LifecycleEventInput =
  | Omit<Extract<ServerLifecycleStreamEvent, { type: "welcome" }>, "sequence">
  | Omit<Extract<ServerLifecycleStreamEvent, { type: "ready" }>, "sequence">;

export interface LifecycleSnapshot {
  readonly sequence: number;
  readonly events: ReadonlyArray<ServerLifecycleStreamEvent>;
}

export class ServerLifecycleEvents extends Context.Service<
  ServerLifecycleEvents,
  {
    readonly publish: (event: LifecycleEventInput) => Effect.Effect<ServerLifecycleStreamEvent>;
    readonly snapshot: Effect.Effect<LifecycleSnapshot>;
    /** Subscribe before reading the snapshot so no event falls between them. */
    readonly subscribe: Effect.Effect<
      PubSub.Subscription<ServerLifecycleStreamEvent>,
      never,
      Scope.Scope
    >;
    /** Completes once the first ready event is published. */
    readonly awaitReady: Effect.Effect<void>;
  }
>()("@starter/server/serverLifecycleEvents") {}

const make = Effect.gen(function* () {
  const pubsub = yield* PubSub.unbounded<ServerLifecycleStreamEvent>();
  const ready = yield* Deferred.make<void>();
  const state = yield* Ref.make<LifecycleSnapshot>({ sequence: 0, events: [] });

  return ServerLifecycleEvents.of({
    publish: Effect.fn("ServerLifecycleEvents.publish")((event: LifecycleEventInput) =>
      Ref.modify(state, (current) => {
        const sequence = current.sequence + 1;
        const next = { ...event, sequence } satisfies ServerLifecycleStreamEvent;
        const events = [next, ...current.events.filter((entry) => entry.type !== next.type)];
        return [next, { sequence, events }] as const;
      }).pipe(
        Effect.tap((event) => PubSub.publish(pubsub, event)),
        Effect.tap((event) =>
          event.type === "ready" ? Deferred.succeed(ready, undefined) : Effect.void,
        ),
      ),
    ),
    snapshot: Ref.get(state),
    awaitReady: Deferred.await(ready),
    subscribe: PubSub.subscribe(pubsub),
  });
});

export const layer = Layer.effect(ServerLifecycleEvents, make);
