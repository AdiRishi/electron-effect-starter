import { EnvironmentAuthorizationError, type NotesStreamEvent } from "@starter/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import { AVAILABLE_CONNECTION_STATE } from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { makeTestRpcClient, preparedFor, SERVER_CONFIG, TARGET } from "../testing/fixtures.ts";
import * as EnvironmentRpc from "./client.ts";
import type * as RpcSession from "./session.ts";

type NotesStream = Stream.Stream<NotesStreamEvent, EnvironmentAuthorizationError>;
type NotesFailure = EnvironmentRpc.EnvironmentRpcStreamFailure<"notes.subscribe">;

const snapshot = (revision: number): NotesStreamEvent => ({
  type: "snapshot",
  revision,
  notes: [],
});

const denied = () =>
  new EnvironmentAuthorizationError({ message: "Not allowed.", requiredScope: "app:read" });

/** A session whose `notes.subscribe` serves each call with the next stream the test scripted. */
const makeSession = Effect.fn("TestRpcSession.make")(function* (
  streams: ReadonlyArray<NotesStream>,
) {
  const calls = yield* Ref.make(0);
  const opened = yield* Queue.unbounded<number>();
  const client = yield* makeTestRpcClient({
    "notes.subscribe": () =>
      Stream.unwrap(
        Ref.getAndUpdate(calls, (count) => count + 1).pipe(
          Effect.tap((call) => Queue.offer(opened, call)),
          Effect.map((call) => streams[call] ?? Stream.never),
        ),
      ),
  });
  const session: RpcSession.RpcSession = {
    client,
    initialConfig: Effect.succeed(SERVER_CONFIG),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
  return { session, calls: Ref.get(calls), nextOpen: Queue.take(opened) };
});

const makeHarness = Effect.fn("TestRpcClientHarness.make")(function* (
  options?: EnvironmentRpc.EnvironmentRpcSubscribeOptions<NotesFailure>,
) {
  const session = yield* SubscriptionRef.make(Option.none<RpcSession.RpcSession>());
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session,
    prepared: yield* SubscriptionRef.make(Option.some(preparedFor(TARGET))),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const rpc = Context.get(
    yield* Layer.build(
      EnvironmentRpc.layer.pipe(
        Layer.provide(Layer.succeed(EnvironmentSupervisor.EnvironmentSupervisor, supervisor)),
      ),
    ),
    EnvironmentRpc.EnvironmentRpcClient,
  );
  const received = yield* Queue.unbounded<NotesStreamEvent>();
  const subscription = yield* rpc.subscribe("notes.subscribe", {}, options).pipe(
    Stream.runForEach((event) => Queue.offer(received, event)),
    Effect.forkChild,
  );
  return {
    subscription,
    next: Queue.take(received),
    publish: (next: RpcSession.RpcSession) => SubscriptionRef.set(session, Option.some(next)),
    drop: SubscriptionRef.set(session, Option.none()),
  };
});

const decodeDefect = Effect.flip(Schema.decodeUnknownEffect(Schema.Number)("not a number"));

describe("EnvironmentRpcClient.subscribe", () => {
  it.effect("follows the replacement session after the socket drops", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const first = yield* makeSession([
        Stream.make(snapshot(1)).pipe(Stream.concat(Stream.never)),
      ]);
      yield* harness.publish(first.session);
      expect(yield* harness.next).toEqual(snapshot(1));

      yield* harness.drop;
      const second = yield* makeSession([Stream.make(snapshot(1))]);
      yield* harness.publish(second.session);

      expect(yield* harness.next).toEqual(snapshot(1));
      expect(harness.subscription.pollUnsafe()).toBeUndefined();
    }),
  );

  it.effect("resubscribes on the same session after a chunk it could not read", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const defect = yield* decodeDefect;
      const session = yield* makeSession([
        Stream.die(defect),
        Stream.make(snapshot(2)).pipe(Stream.concat(Stream.never)),
      ]);
      yield* harness.publish(session.session);
      expect(yield* session.nextOpen).toBe(0);

      yield* TestClock.adjust("1 second");
      expect(yield* harness.next).toEqual(snapshot(2));
      expect(yield* session.calls).toBe(2);
    }),
  );

  it.effect("reports a server failure and recovers on the next session instead of ending", () =>
    Effect.gen(function* () {
      const failures = yield* Queue.unbounded<Cause.Cause<NotesFailure>>();
      const harness = yield* makeHarness({
        onExpectedFailure: (cause) => Queue.offer(failures, cause),
      });
      const first = yield* makeSession([Stream.fail(denied())]);
      yield* harness.publish(first.session);

      const failure = yield* Queue.take(failures);
      expect(Cause.squash(failure)).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
      yield* TestClock.adjust("1 minute");
      expect(yield* first.calls).toBe(1);
      expect(harness.subscription.pollUnsafe()).toBeUndefined();

      const second = yield* makeSession([Stream.make(snapshot(1))]);
      yield* harness.publish(second.session);
      expect(yield* harness.next).toEqual(snapshot(1));
    }),
  );

  it.effect("reports a defect and waits for the next session without retrying it", () =>
    Effect.gen(function* () {
      const defects = yield* Queue.unbounded<Cause.Cause<unknown>>();
      const harness = yield* makeHarness({ onDefect: (cause) => Queue.offer(defects, cause) });
      const first = yield* makeSession([Stream.die(new Error("handler bug"))]);
      yield* harness.publish(first.session);

      expect(Cause.squash(yield* Queue.take(defects))).toMatchObject({ message: "handler bug" });
      yield* TestClock.adjust("1 minute");
      expect(yield* first.calls).toBe(1);
      expect(harness.subscription.pollUnsafe()).toBeUndefined();

      const second = yield* makeSession([Stream.make(snapshot(1))]);
      yield* harness.publish(second.session);
      expect(yield* harness.next).toEqual(snapshot(1));
    }),
  );
});
