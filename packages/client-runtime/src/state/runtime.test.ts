import { WS_METHODS } from "@starter/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { AVAILABLE_CONNECTION_STATE } from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { describeTransportError } from "../errors/transport.ts";
import * as EnvironmentRpc from "../rpc/client.ts";
import type * as RpcSession from "../rpc/session.ts";
import { makeTestRpcClient, SERVER_CONFIG, TARGET } from "../testing/fixtures.ts";
import { createRpcCommand, makeClientRuntimeContext } from "./runtime.ts";

describe("createRpcCommand", () => {
  it.effect("reports a request its closing session interrupted as a dropped connection", () =>
    Effect.gen(function* () {
      const requested = yield* Deferred.make<void>();
      const clientScope = yield* Scope.make();
      const client = yield* makeTestRpcClient({
        "notes.create": () =>
          Deferred.succeed(requested, undefined).pipe(Effect.andThen(Effect.never)),
      }).pipe(Scope.provide(clientScope));
      const session: RpcSession.RpcSession = {
        client,
        initialConfig: Effect.succeed(SERVER_CONFIG),
        ready: Effect.void,
        probe: Effect.void,
        inboundFrames: Effect.succeed(0),
        awaitingReply: Effect.succeed(false),
        closed: Effect.never,
      };
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(session)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const context = makeClientRuntimeContext(
        EnvironmentRpc.layer.pipe(
          Layer.provideMerge(
            Layer.succeed(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          ),
        ),
      );
      const createNote = createRpcCommand(context, WS_METHODS.notesCreate, (event) => event.note);
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      yield* AtomRegistry.mount(registry, createNote);

      registry.set(createNote, { title: "Groceries" });
      const result = yield* AtomRegistry.getResult(registry, createNote, {
        suspendOnWaiting: true,
      }).pipe(Effect.exit, Effect.forkChild);
      yield* Deferred.await(requested);
      yield* Scope.close(clientScope, Exit.void);

      const exit = yield* Fiber.join(result);
      expect(Exit.isFailure(exit) && describeTransportError(Cause.squash(exit.cause))).toBe(
        "The connection to the server dropped before it answered. The request may or may not have run.",
      );
    }),
  );
});
