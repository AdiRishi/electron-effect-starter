import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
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

function recordLogs(logs: Array<unknown>, annotations?: Array<unknown>) {
  return Logger.layer(
    [
      Logger.make(({ message, fiber }) => {
        logs.push(message);
        annotations?.push(fiber.getRef(References.CurrentLogAnnotations));
      }),
    ],
    { mergeWithExisting: false },
  );
}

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
  readonly ready?: (attempt: number) => Effect.Effect<void, ConnectionAttemptError>;
  readonly probe?: (attempt: number) => Effect.Effect<void, ConnectionAttemptError>;
  readonly awaitingReply?: (attempt: number) => Effect.Effect<boolean>;
  readonly checkHost?: Effect.Effect<ConnectionDriver.HostCheck>;
  readonly connectivity?: Connectivity.Connectivity["Service"];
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
    yield* reportProgress({ stage: "opening" });

    const sessionNumber = yield* Ref.updateAndGet(sessionCount, (count) => count + 1);
    const closed = yield* Deferred.make<never, ConnectionAttemptError>();
    yield* Ref.update(closedSessions, (sessions) => [...sessions, closed]);
    const session = yield* Effect.acquireRelease(
      Effect.succeed({
        client,
        initialConfig: Effect.succeed(SERVER_CONFIG),
        ready: options?.ready?.(sessionNumber) ?? Effect.void,
        probe: options?.probe?.(sessionNumber) ?? Effect.void,
        inboundFrames: Effect.succeed(0),
        awaitingReply: options?.awaitingReply?.(sessionNumber) ?? Effect.succeed(false),
        closed: Deferred.await(closed),
      } satisfies RpcSession.RpcSession),
      () => Ref.update(releaseCount, (count) => count + 1),
    );
    yield* reportProgress({ stage: "synchronizing" });
    yield* session.ready;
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
      options?.connectivity ??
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

  it.effect("does not let the initial connect signal cancel the first attempt", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* harness.start(TARGET);

      yield* supervisor.connect;
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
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

  it.effect("converts unexpected driver defects into retryable failures", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 1 ? Effect.die(new Error("Native transport defect.")) : Effect.void,
      });
      const logs: Array<unknown> = [];
      const annotations: Array<unknown> = [];
      const supervisor = yield* harness
        .start(TARGET, { initiallyDesired: true })
        .pipe(Effect.provide(recordLogs(logs, annotations)));

      const failed = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      expect(failed).toMatchObject({
        lastFailure: {
          _tag: "ConnectionTransientError",
          reason: "transport",
          message: "Test environment connection failed unexpectedly.",
        },
      });
      expect(logs).toMatchObject([
        ["Connection attempt failed with an unexpected defect.", { errorName: "Error" }],
      ]);
      expect(annotations).toMatchObject([{ "environment.id": TARGET.environmentId }]);

      yield* TestClock.adjust("3 seconds");
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
    }),
  );

  it.effect("does not let platform wakeups reset an in-flight attempt", () =>
    Effect.gen(function* () {
      const firstAttemptStarted = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        prepare: () =>
          Deferred.succeed(firstAttemptStarted, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const supervisor = yield* harness.start(TARGET, { initiallyDesired: true });

      yield* Deferred.await(firstAttemptStarted);
      yield* Effect.all(
        [
          harness.wake("network-changed"),
          harness.wake("application-active"),
          harness.wake("network-changed"),
        ],
        { concurrency: "unbounded" },
      );
      yield* Effect.yieldNow;

      expect(yield* Ref.get(harness.prepareCount)).toBe(1);

      yield* TestClock.adjust("15 seconds");
      const retrying = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );

      expect(retrying).toMatchObject({
        lastFailure: {
          _tag: "ConnectionTransientError",
          reason: "timeout",
          message: "Test environment did not respond during connection setup.",
        },
      });
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
      expect(yield* Ref.get(harness.sessionCount)).toBe(0);
    }),
  );

  it.effect("retries when a session never becomes ready", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ ready: () => Effect.never });
      const supervisor = yield* harness.start(TARGET, { initiallyDesired: true });

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connecting" && state.stage === "synchronizing",
      );
      // 15 seconds of setup plus 75 for the snapshot; setup finished instantly.
      yield* TestClock.adjust("89 seconds");
      expect((yield* SubscriptionRef.get(supervisor.state)).stage).toBe("synchronizing");

      yield* TestClock.adjust("1 second");
      const retrying = yield* awaitState(supervisor.state, (state) => state.phase === "backoff");

      expect(retrying).toMatchObject({
        phase: "backoff",
        lastFailure: {
          _tag: "ConnectionTransientError",
          reason: "timeout",
          message: "Test environment did not respond during connection setup.",
        },
      });
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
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

  it.effect("publishes each step of a reconnect once", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* harness.start(TARGET, { initiallyDesired: true });
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      const states = yield* SubscriptionRef.changes(supervisor.state).pipe(
        Stream.takeUntil((state) => state.phase === "connected" && state.generation === 2),
        Stream.map((state) => [state.phase, state.stage]),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );
      // Ends at the lease the disconnect below clears, which every version publishes.
      let cleared = 0;
      const leases = yield* SubscriptionRef.changes(supervisor.session).pipe(
        Stream.takeUntil((session) => Option.isNone(session) && ++cleared === 2),
        Stream.map(Option.isSome),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );

      yield* harness.closeLatestSession;
      yield* TestClock.adjust("250 millis");
      expect(yield* Fiber.join(states)).toEqual([
        ["connected", null],
        ["backoff", null],
        ["connecting", "preparing"],
        ["connecting", "opening"],
        ["connecting", "synchronizing"],
        ["connected", null],
      ]);

      yield* supervisor.disconnect;
      expect(yield* Fiber.join(leases)).toEqual([true, false, true, false]);
    }),
  );

  it.effect("does not report a session lost while suspended as a failed connection", () =>
    Effect.gen(function* () {
      const allowReconnect = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        prepare: (attempt) => (attempt === 2 ? Deferred.await(allowReconnect) : Effect.void),
      });
      const supervisor = yield* harness.start(TARGET, { initiallyDesired: true });

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      // The OS killed the socket while the app was suspended; its close arrives
      // before the app reports it is active again.
      yield* harness.closeLatestSession;
      const waiting = yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      expect(waiting.lastFailure).toBeNull();

      yield* harness.wake("application-active");
      const replacing = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connecting" && state.stage === "preparing",
      );
      expect(replacing.lastFailure).toBeNull();

      yield* Deferred.succeed(allowReconnect, undefined);
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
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

  it.effect(
    "keeps a live session when the automatic follow-up to a slow foreground probe answers",
    () =>
      Effect.gen(function* () {
        const probeCount = yield* Ref.make(0);
        const probeStarted = yield* Queue.unbounded<number>();
        const harness = yield* makeHarness({
          probe: () =>
            Ref.updateAndGet(probeCount, (count) => count + 1).pipe(
              Effect.tap((call) => Queue.offer(probeStarted, call)),
              Effect.flatMap((call) => (call === 1 ? Effect.never : Effect.void)),
            ),
        });
        const supervisor = yield* harness.start(TARGET, { initiallyDesired: true });

        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 1,
        );
        yield* harness.wake("application-active");
        expect(yield* Queue.take(probeStarted)).toBe(1);
        // A busy server misses the foreground probe deadline once while the
        // socket stays open; the supervisor asks again on its own.
        yield* TestClock.adjust("15 seconds");
        expect(yield* Queue.take(probeStarted)).toBe(2);
        yield* TestClock.adjust("30 seconds");

        expect(yield* Ref.get(harness.releaseCount)).toBe(0);
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);
        expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
          phase: "connected",
          generation: 1,
        });
      }),
  );

  it.effect("reconnects immediately when the foreground liveness probe fails", () =>
    Effect.gen(function* () {
      const allowReconnect = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        prepare: (attempt) => (attempt === 2 ? Deferred.await(allowReconnect) : Effect.void),
        probe: (session) =>
          session === 1 ? Effect.fail(transient("The live session is stale.")) : Effect.void,
      });
      const supervisor = yield* harness.start(TARGET, { initiallyDesired: true });

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active");
      const reconnecting = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connecting",
      );
      expect(reconnecting.attempt).toBe(1);
      expect(reconnecting.lastFailure).toBeNull();
      expect(Option.isNone(yield* SubscriptionRef.get(supervisor.session))).toBe(true);

      yield* Deferred.succeed(allowReconnect, undefined);
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2 && state.attempt === 1,
      );

      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }),
  );

  it.effect("leaves a web or desktop foreground probe to its own deadline", () =>
    Effect.gen(function* () {
      const hostChecks = yield* Ref.make(0);
      const harness = yield* makeHarness({
        probe: (session) => (session === 1 ? Effect.sleep("4 seconds") : Effect.void),
        // The probe's late answer is a frame, so nothing stays unanswered.
        awaitingReply: () => Effect.succeed(false),
        checkHost: Ref.update(hostChecks, (count) => count + 1).pipe(Effect.as("answered")),
      });
      const supervisor = yield* harness.start(LOOPBACK_TARGET, { initiallyDesired: true });

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active");
      yield* TestClock.adjust("20 seconds");

      expect(yield* Ref.get(hostChecks)).toBe(0);
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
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

  it.effect("connects to the primary environment while the device reports offline", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ networkStatus: "offline" });
      const supervisor = yield* harness.start(TARGET, { initiallyDesired: true });

      const settled = yield* awaitState(
        supervisor.state,
        (state) => state.phase !== "available" && state.phase !== "connecting",
      );

      expect(settled).toMatchObject({
        phase: "connected",
        network: "unknown",
        attempt: 1,
        lastFailure: null,
      });
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
    }),
  );

  it.effect(
    "keeps a primary attempt through an offline report and restarts it when the network returns",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          prepare: (attempt) =>
            attempt === 1
              ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.void,
        });
        const supervisor = yield* harness.start(TARGET, { initiallyDesired: true });

        yield* Deferred.await(started);
        yield* harness.setNetwork("offline");
        yield* TestClock.adjust("1 second");
        expect(yield* Ref.get(harness.prepareCount)).toBe(1);

        yield* harness.setNetwork("online");
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        expect(yield* Ref.get(harness.prepareCount)).toBe(2);
      }),
  );

  it.effect("replaces a silent socket even while the network reports offline", () =>
    Effect.gen(function* () {
      const probes = yield* Queue.unbounded<number>();
      const harness = yield* makeHarness({
        awaitingReply: (session) => Effect.succeed(session === 1),
        probe: (session) =>
          session === 1
            ? Queue.offer(probes, session).pipe(Effect.andThen(Effect.never))
            : Effect.void,
      });
      const supervisor = yield* harness.start(LOOPBACK_TARGET, { initiallyDesired: true });

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.setNetwork("offline");
      expect(yield* Queue.take(probes)).toBe(1);
      yield* TestClock.adjust("500 millis");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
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

  it.effect("does not lose an explicit disconnect among concurrent wakeup signals", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* harness.start(TARGET, { initiallyDesired: true });

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* Effect.all(
        [
          supervisor.disconnect,
          harness.wake("network-changed"),
          harness.wake("application-active"),
          harness.wake("network-changed"),
        ],
        { concurrency: "unbounded" },
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "available");

      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
      expect(Option.isNone(yield* SubscriptionRef.get(supervisor.session))).toBe(true);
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

  it.effect("hears the network return after its connectivity stream died", () =>
    Effect.gen(function* () {
      const status = yield* SubscriptionRef.make<NetworkStatus>("offline");
      const subscriptions = yield* Ref.make(0);
      const dying = Connectivity.Connectivity.of({
        status: SubscriptionRef.get(status),
        changes: Stream.unwrap(
          Ref.updateAndGet(subscriptions, (count) => count + 1).pipe(
            Effect.map((count) =>
              count === 1
                ? Stream.die(new Error("platform connectivity stream died"))
                : SubscriptionRef.changes(status),
            ),
          ),
        ),
      });
      const harness = yield* makeHarness({ connectivity: dying });
      const supervisor = yield* harness.start(TARGET, { initiallyDesired: true });
      yield* TestClock.adjust("10 minutes");
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        network: "unknown",
      });

      yield* SubscriptionRef.set(status, "online");
      yield* TestClock.adjust("10 minutes");
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        network: "online",
      });
    }),
  );
});
