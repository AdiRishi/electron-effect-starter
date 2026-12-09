import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import type * as RpcSession from "../rpc/session.ts";
import { makeTestRpcClient, preparedFor, SERVER_CONFIG, TARGET } from "../testing/fixtures.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  type ConnectionAttemptError,
  ConnectionBlockedError,
  ConnectionTransientError,
  type NetworkStatus,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "./model.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const LOOPBACK_TARGET = new PrimaryConnectionTarget({
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: "http://127.0.0.1:3773",
  wsBaseUrl: "ws://127.0.0.1:3773",
});

const transient = (detail = "Connection failed.") =>
  new ConnectionTransientError({ reason: "transport", detail });

const blocked = () =>
  new ConnectionBlockedError({ reason: "authentication", detail: "Authentication required." });

const awaitState = (
  state: SubscriptionRef.SubscriptionRef<SupervisorConnectionState>,
  predicate: (value: SupervisorConnectionState) => boolean,
) =>
  SubscriptionRef.changes(state).pipe(
    Stream.filter(predicate),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

const makeHarness = Effect.fn("TestConnectionHarness.make")(function* (options?: {
  readonly networkStatus?: NetworkStatus;
  readonly prepare?: (attempt: number) => Effect.Effect<void, ConnectionAttemptError>;
  readonly probe?: (attempt: number) => Effect.Effect<void, ConnectionAttemptError>;
  readonly awaitingReply?: (attempt: number) => Effect.Effect<boolean>;
  readonly checkHost?: Effect.Effect<ConnectionDriver.HostCheck>;
}) {
  const networkStatus = yield* SubscriptionRef.make<NetworkStatus>(
    options?.networkStatus ?? "online",
  );
  const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
  const prepareCount = yield* Ref.make(0);
  const sessionCount = yield* Ref.make(0);
  const releaseCount = yield* Ref.make(0);
  const closedSessions = yield* Ref.make<
    ReadonlyArray<Deferred.Deferred<never, ConnectionAttemptError>>
  >([]);
  const client = yield* makeTestRpcClient();

  const connect = Effect.fn("TestConnectionDriver.connect")(function* (
    target: PrimaryConnectionTarget,
    reportProgress: (progress: ConnectionDriver.ConnectionDriverProgress) => Effect.Effect<void>,
  ) {
    yield* reportProgress({ stage: "preparing" });
    const attempt = yield* Ref.updateAndGet(prepareCount, (count) => count + 1);
    yield* options?.prepare?.(attempt) ?? Effect.void;
    const prepared = preparedFor(target);
    yield* reportProgress({ stage: "opening", prepared });

    const sessionNumber = yield* Ref.updateAndGet(sessionCount, (count) => count + 1);
    const closed = yield* Deferred.make<never, ConnectionAttemptError>();
    yield* Ref.update(closedSessions, (sessions) => [...sessions, closed]);
    const session = yield* Effect.acquireRelease(
      Effect.succeed({
        client,
        initialConfig: Effect.succeed(SERVER_CONFIG),
        ready: Effect.void,
        probe: options?.probe?.(sessionNumber) ?? Effect.void,
        inboundFrames: Effect.succeed(0),
        awaitingReply: options?.awaitingReply?.(sessionNumber) ?? Effect.succeed(false),
        closed: Deferred.await(closed),
      } satisfies RpcSession.RpcSession),
      () => Ref.update(releaseCount, (count) => count + 1),
    );
    yield* reportProgress({ stage: "synchronizing", prepared, session });
    return { prepared, session } satisfies ConnectionDriver.ConnectionLease;
  });

  const dependencies = Layer.mergeAll(
    // The top of every jitter range, so each delay is exact.
    Layer.succeed(Random.Random, {
      nextDoubleUnsafe: () => 1 - Number.EPSILON,
      nextIntUnsafe: () => 0,
    }),
    Layer.succeed(
      Connectivity.Connectivity,
      Connectivity.Connectivity.of({
        status: SubscriptionRef.get(networkStatus),
        changes: SubscriptionRef.changes(networkStatus),
      }),
    ),
    Layer.succeed(
      ConnectionWakeups.ConnectionWakeups,
      ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.fromQueue(wakeups) }),
    ),
    Layer.succeed(
      ConnectionDriver.ConnectionDriver,
      ConnectionDriver.ConnectionDriver.of({
        connect,
        checkHost: () => options?.checkHost ?? Effect.succeed("answered"),
      }),
    ),
  );

  return {
    start: (
      target: PrimaryConnectionTarget,
      options?: EnvironmentSupervisor.EnvironmentSupervisorOptions,
    ) =>
      Layer.build(
        EnvironmentSupervisor.layer(target, options).pipe(Layer.provide(dependencies)),
      ).pipe(Effect.map(Context.get(EnvironmentSupervisor.EnvironmentSupervisor))),
    setNetwork: (status: NetworkStatus) => SubscriptionRef.set(networkStatus, status),
    prepareCount,
    sessionCount,
    releaseCount,
    wake: (reason: ConnectionWakeups.ConnectionWakeup) => Queue.offer(wakeups, reason),
    closeLatestSession: Effect.gen(function* () {
      const latest = (yield* Ref.get(closedSessions)).at(-1);
      if (latest) yield* Deferred.done(latest, Exit.fail(transient("Session closed.")));
    }),
  };
});

describe("EnvironmentSupervisor", () => {
  it.effect("connects once desired and publishes each stage of the attempt", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* harness.start(TARGET);
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("available");
      expect(yield* Ref.get(harness.prepareCount)).toBe(0);

      const states = yield* SubscriptionRef.changes(supervisor.state).pipe(
        Stream.takeUntil((state) => state.phase === "connected"),
        Stream.map((state) => [state.phase, state.stage]),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* supervisor.connect;

      expect(yield* Fiber.join(states)).toEqual([
        ["available", null],
        ["connecting", "preparing"],
        ["connecting", "opening"],
        ["connecting", "synchronizing"],
        ["connected", null],
      ]);
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        attempt: 1,
        generation: 1,
        lastFailure: null,
      });
      expect(Option.isSome(yield* SubscriptionRef.get(supervisor.session))).toBe(true);
    }),
  );

  it.effect("backs off exponentially from 2 seconds up to 5 minutes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ prepare: () => Effect.fail(transient()) });
      const supervisor = yield* harness.start(TARGET, { initiallyDesired: true });

      const delays: Array<number> = [];
      for (let attempt = 1; attempt <= 10; attempt++) {
        const waiting = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "backoff" && state.attempt === attempt,
        );
        const delay = (waiting.retryAt ?? 0) - (yield* Clock.currentTimeMillis);
        delays.push(delay);
        yield* TestClock.adjust(delay);
      }

      expect(delays).toEqual([
        2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000, 300_000,
      ]);
    }),
  );

  it.effect.each([
    { upFor: "30 seconds", retryAfterMs: 250 },
    { upFor: "29 seconds", retryAfterMs: 8_000 },
  ] as const)(
    "after a session up for $upFor is lost, retries in $retryAfterMs ms",
    ({ upFor, retryAfterMs }) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          prepare: (attempt) => (attempt <= 2 ? Effect.fail(transient()) : Effect.void),
        });
        const supervisor = yield* harness.start(TARGET, { initiallyDesired: true });

        yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
        yield* TestClock.adjust("2 seconds");
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "backoff" && state.attempt === 2,
        );
        yield* TestClock.adjust("4 seconds");
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");

        yield* TestClock.adjust(upFor);
        yield* harness.closeLatestSession;
        const waiting = yield* awaitState(supervisor.state, (state) => state.phase === "backoff");

        expect((waiting.retryAt ?? 0) - (yield* Clock.currentTimeMillis)).toBe(retryAfterMs);
        // Losing a live session is not a failed connection.
        expect(waiting.lastFailure).toBeNull();
      }),
  );

  it.effect("probes the live session on application activation instead of reconnecting", () =>
    Effect.gen(function* () {
      const probes = yield* Queue.unbounded<number>();
      const harness = yield* makeHarness({ probe: (session) => Queue.offer(probes, session) });
      const supervisor = yield* harness.start(TARGET, { initiallyDesired: true });

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active");

      expect(yield* Queue.take(probes)).toBe(1);
      yield* TestClock.adjust("1 minute");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connected");
    }),
  );

  it.effect("reconnects at once when a foreground probe and its follow-up go unanswered", () =>
    Effect.gen(function* () {
      const probes = yield* Queue.unbounded<number>();
      const harness = yield* makeHarness({
        probe: (session) =>
          Queue.offer(probes, session).pipe(
            Effect.andThen(session === 1 ? Effect.never : Effect.void),
          ),
      });
      const supervisor = yield* harness.start(TARGET, { initiallyDesired: true });

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active");
      expect(yield* Queue.take(probes)).toBe(1);
      // A busy server can miss one probe, so the first miss only asks again.
      yield* TestClock.adjust("15 seconds");
      expect(yield* Queue.take(probes)).toBe(1);
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);

      yield* TestClock.adjust("15 seconds");
      const replaced = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );

      expect(replaced).toMatchObject({ attempt: 1, lastFailure: null });
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }),
  );

  it.effect("probes a session only once a request goes unanswered", () =>
    Effect.gen(function* () {
      const awaiting = yield* Ref.make(false);
      const probes = yield* Queue.unbounded<number>();
      const harness = yield* makeHarness({
        awaitingReply: (session) => (session === 1 ? Ref.get(awaiting) : Effect.succeed(false)),
        probe: (session) =>
          Queue.offer(probes, session).pipe(
            Effect.andThen(session === 1 ? Effect.never : Effect.void),
          ),
        // The host is unreachable too, so only the probe deadline decides.
        checkHost: Effect.succeed("silent"),
      });
      const supervisor = yield* harness.start(TARGET, { initiallyDesired: true });
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      yield* TestClock.adjust("10 seconds");
      expect(yield* Queue.size(probes)).toBe(0);

      yield* Ref.set(awaiting, true);
      yield* TestClock.adjust("2 seconds");
      expect(yield* Queue.take(probes)).toBe(1);

      yield* TestClock.adjust("15 seconds");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }),
  );

  it.effect.each([
    { host: "remote", target: TARGET, silentForMs: 2_500 },
    { host: "loopback", target: LOOPBACK_TARGET, silentForMs: 500 },
  ])(
    "replaces a $host socket that stays silent while its host answers afresh",
    ({ target, silentForMs }) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          awaitingReply: (session) => Effect.succeed(session === 1),
          probe: (session) => (session === 1 ? Effect.never : Effect.void),
        });
        const supervisor = yield* harness.start(target, { initiallyDesired: true });
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");

        // The request goes unanswered on the second check, then the socket
        // check waits half a second before it asks the host.
        yield* TestClock.adjust(2_000 + silentForMs - 1);
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);

        yield* TestClock.adjust(1);
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(yield* Ref.get(harness.releaseCount)).toBe(1);
      }),
  );

  it.effect("connects to a loopback host while the device reports offline", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ networkStatus: "offline" });
      const supervisor = yield* harness.start(LOOPBACK_TARGET, { initiallyDesired: true });

      const connected = yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      expect(connected).toMatchObject({ network: "unknown", attempt: 1, lastFailure: null });
    }),
  );

  it.effect("waits offline to reach a remote host until the network returns", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ networkStatus: "offline" });
      const supervisor = yield* harness.start(TARGET, { initiallyDesired: true });

      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "offline",
        network: "offline",
      });
      yield* TestClock.adjust("10 minutes");
      expect(yield* Ref.get(harness.prepareCount)).toBe(0);

      yield* harness.setNetwork("online");
      const connected = yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(connected).toMatchObject({ network: "online", attempt: 1 });
    }),
  );

  it.effect("waits offline instead of backing off when a remote session drops while offline", () =>
    Effect.gen(function* () {
      const probes = yield* Queue.unbounded<number>();
      const harness = yield* makeHarness({ probe: (session) => Queue.offer(probes, session) });
      const supervisor = yield* harness.start(TARGET, { initiallyDesired: true });
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      // The probe answers, so an offline report alone keeps the live session.
      yield* harness.setNetwork("offline");
      expect(yield* Queue.take(probes)).toBe(1);
      yield* TestClock.adjust("10 seconds");
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        network: "offline",
      });

      yield* harness.closeLatestSession;
      yield* awaitState(supervisor.state, (state) => state.phase === "offline");
      yield* TestClock.adjust("10 minutes");
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);

      yield* harness.setNetwork("online");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
    }),
  );

  it.effect("tries an explicit retry while the device reports offline", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ networkStatus: "offline" });
      const supervisor = yield* harness.start(TARGET, { initiallyDesired: true });
      yield* awaitState(supervisor.state, (state) => state.phase === "offline");

      yield* supervisor.retryNow;

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
    }),
  );

  it.effect("does not probe a live session when the window takes focus", () =>
    Effect.gen(function* () {
      const probes = yield* Queue.unbounded<number>();
      const harness = yield* makeHarness({ probe: (session) => Queue.offer(probes, session) });
      const supervisor = yield* harness.start(TARGET, { initiallyDesired: true });
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      yield* harness.wake("application-focused");
      yield* TestClock.adjust("1 minute");

      expect(yield* Queue.size(probes)).toBe(0);
    }),
  );

  it.effect.each(["backoff", "blocked"] as const)(
    "does not cut a %s connection's wait short when the window takes focus",
    (phase) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          prepare: () => Effect.fail(phase === "blocked" ? blocked() : transient()),
        });
        const supervisor = yield* harness.start(TARGET, { initiallyDesired: true });
        yield* awaitState(supervisor.state, (state) => state.phase === phase);

        yield* harness.wake("application-focused");
        // The first retry of a transient failure waits 2 seconds.
        yield* TestClock.adjust("1999 millis");

        expect(yield* Ref.get(harness.prepareCount)).toBe(1);
      }),
  );

  it.effect("retries at once from the start of the ladder when asked during a backoff", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt) => (attempt <= 2 ? Effect.fail(transient()) : Effect.void),
      });
      const supervisor = yield* harness.start(TARGET, { initiallyDesired: true });
      yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      yield* TestClock.adjust("2 seconds");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 2,
      );

      yield* supervisor.retryNow;

      const connected = yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(connected).toMatchObject({ attempt: 1, lastFailure: null });
      expect(yield* Ref.get(harness.prepareCount)).toBe(3);
    }),
  );

  it.effect("releases the live session on disconnect and stays idle until asked to connect", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* harness.start(TARGET, { initiallyDesired: true });
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      yield* supervisor.disconnect;
      yield* awaitState(supervisor.state, (state) => state.phase === "available");
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
      expect(Option.isNone(yield* SubscriptionRef.get(supervisor.session))).toBe(true);
      yield* TestClock.adjust("10 minutes");
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);

      yield* supervisor.connect;
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
    }),
  );

  it.effect.each(["retry", "application-active"] as const)(
    "parks a blocked connection until %s",
    (trigger) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          prepare: (attempt) => (attempt === 1 ? Effect.fail(blocked()) : Effect.void),
        });
        const supervisor = yield* harness.start(TARGET, { initiallyDesired: true });

        const parked = yield* awaitState(supervisor.state, (state) => state.phase === "blocked");
        expect(parked.lastFailure).toMatchObject({
          _tag: "ConnectionBlockedError",
          reason: "authentication",
        });
        yield* TestClock.adjust("1 hour");
        expect(yield* Ref.get(harness.prepareCount)).toBe(1);

        yield* trigger === "retry" ? supervisor.retryNow : harness.wake(trigger);
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        expect(yield* Ref.get(harness.prepareCount)).toBe(2);
      }),
  );

  it.effect("releases the session and stops retrying when its scope closes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const scope = yield* Scope.make();
      const supervisor = yield* harness
        .start(TARGET, { initiallyDesired: true })
        .pipe(Scope.provide(scope));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      yield* Scope.close(scope, Exit.void);
      yield* TestClock.adjust("10 minutes");

      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
      expect(Option.isNone(yield* SubscriptionRef.get(supervisor.session))).toBe(true);
    }),
  );
});
