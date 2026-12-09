import {
  isLocalLoopbackHost,
  isPrivateNetworkHost,
  isSharedAddressSpaceHost,
  isTailnetHost,
} from "@starter/shared/hostClassification";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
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

import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import type * as RpcSession from "../rpc/session.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  type ConnectionAttemptError,
  ConnectionTransientError,
  type NetworkStatus,
  type PreparedConnection,
  type PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "./model.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const RETRY_BASE_DELAY_MS = 1_000;
const RETRY_MAX_DELAY_MS = 300_000;
const SESSION_LOSS_RETRY_DELAY_MS = 250;
// A cold server with a large database can take longer than 15 seconds to
// answer, and that is not a reason to drop a working connection.
const establishmentTimeout = Duration.seconds(15);
const synchronizationTimeout = Duration.seconds(75);
const CONNECTION_PROBE_TIMEOUT = "15 seconds";
const QUICK_CONNECTION_PROBE_TIMEOUT = "3 seconds";
// A probe still unanswered this long checks the host with a fresh request. If
// the host answers while the socket stays silent, the socket is dead.
const SILENT_SOCKET_CHECK_AFTER = "500 millis";
const SILENT_SOCKET_RECHECK_EVERY = "1 second";
const FRAME_CHECK_EVERY = "100 millis";
// A request no frame has followed for this long checks the socket, which the
// ping timeout would otherwise leave stalled for 15 seconds or more.
const UNANSWERED_REQUEST_CHECK_EVERY = "1 second";
// Off the LAN one lost packet can stall a live socket for a second, so a remote
// socket must stay silent this long. It ends before QUICK_CONNECTION_PROBE_TIMEOUT
// so a retry replaces a silent socket instead of timing out.
const REMOTE_SILENT_SOCKET_AFTER = "2500 millis";
const BACKOFF_RESET_AFTER_MS = 30_000;

interface SupervisorIntent {
  readonly desired: boolean;
  readonly network: NetworkStatus;
}

type SupervisorSignal =
  | { readonly _tag: "ConnectRequested" }
  | { readonly _tag: "DisconnectRequested" }
  | { readonly _tag: "RetryRequested" }
  | { readonly _tag: "NetworkChanged"; readonly network: NetworkStatus }
  | { readonly _tag: "Wakeup"; readonly reason: ConnectionWakeups.ConnectionWakeup };

// What a connected lease reacts to: a queued signal, or its own check finding
// a request that the socket never answered.
type ConnectedLeaseSignal = SupervisorSignal | { readonly _tag: "RequestUnanswered" };

type AttemptOutcome =
  | {
      readonly _tag: "Interrupted";
      readonly established: boolean;
      readonly stable: boolean;
      readonly resetRetry: boolean;
    }
  | {
      readonly _tag: "Failure";
      readonly established: boolean;
      readonly stable: boolean;
      readonly error: ConnectionAttemptError;
    };

type EstablishmentEvent =
  | {
      readonly _tag: "Completed";
      readonly exit: Exit.Exit<ConnectionDriver.ConnectionLease, ConnectionAttemptError>;
    }
  | { readonly _tag: "Interrupted"; readonly resetRetry: boolean }
  | { readonly _tag: "TimedOut" };

export interface EnvironmentSupervisorOptions {
  readonly initiallyDesired?: boolean;
}

function retryDelayMs(failureCount: number, random: number): number {
  const ceiling = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** (failureCount + 1));
  return Math.round(ceiling / 2 + (ceiling / 2) * random);
}

// Every reader of these refs wakes on each publish, and an attempt reports a
// stage or lease it already holds. Only a change is published.
function setIfChanged<A>(
  ref: SubscriptionRef.SubscriptionRef<A>,
  next: A,
  same: (current: A, next: A) => boolean,
) {
  return SubscriptionRef.updateSome(ref, (current) =>
    same(current, next) ? Option.none() : Option.some(next),
  );
}

const sameConnectionState = (current: SupervisorConnectionState, next: SupervisorConnectionState) =>
  (Object.keys(next) as Array<keyof SupervisorConnectionState>).every((key) =>
    Object.is(current[key], next[key]),
  );

const setLease = <A>(
  ref: SubscriptionRef.SubscriptionRef<Option.Option<A>>,
  next: Option.Option<A>,
) =>
  setIfChanged(
    ref,
    next,
    (current, value) => Option.getOrUndefined(current) === Option.getOrUndefined(value),
  );

/** A loopback or LAN host answers a fresh request within a few seconds or is not there. */
function answersQuickly(hostname: string): boolean {
  if (isLocalLoopbackHost(hostname)) return true;
  return (
    !isTailnetHost(hostname) &&
    !isSharedAddressSpaceHost(hostname) &&
    isPrivateNetworkHost(hostname)
  );
}

function availableState(intent: SupervisorIntent, generation: number): SupervisorConnectionState {
  return {
    desired: false,
    network: intent.network,
    phase: "available",
    stage: null,
    attempt: 0,
    generation,
    lastFailure: null,
    retryAt: null,
  };
}

function offlineState(
  intent: SupervisorIntent,
  generation: number,
  attempt: number,
  lastFailure: ConnectionAttemptError | null,
): SupervisorConnectionState {
  return {
    desired: true,
    network: intent.network,
    phase: "offline",
    stage: null,
    attempt,
    generation,
    lastFailure,
    retryAt: null,
  };
}

function connectingState(
  intent: SupervisorIntent,
  generation: number,
  attempt: number,
  lastFailure: ConnectionAttemptError | null,
  stage: SupervisorConnectionState["stage"] = "preparing",
): SupervisorConnectionState {
  return {
    desired: true,
    network: intent.network,
    phase: "connecting",
    stage,
    attempt,
    generation,
    lastFailure,
    retryAt: null,
  };
}

function unexpectedFailure(target: PrimaryConnectionTarget): ConnectionAttemptError {
  return new ConnectionTransientError({
    reason: "transport",
    detail: `${target.label} connection failed unexpectedly.`,
  });
}

function failureFromCause(
  target: PrimaryConnectionTarget,
  cause: Cause.Cause<ConnectionAttemptError>,
  established: boolean,
  stable: boolean,
): AttemptOutcome {
  return {
    _tag: "Failure",
    established,
    stable,
    error: cause.reasons.find(Cause.isFailReason)?.error ?? unexpectedFailure(target),
  };
}

const isForegroundProbe = (next: ConnectedLeaseSignal) =>
  next._tag === "Wakeup" && next.reason === "application-active";

export class EnvironmentSupervisor extends Context.Service<
  EnvironmentSupervisor,
  {
    readonly target: PrimaryConnectionTarget;
    readonly state: SubscriptionRef.SubscriptionRef<SupervisorConnectionState>;
    readonly session: SubscriptionRef.SubscriptionRef<Option.Option<RpcSession.RpcSession>>;
    readonly prepared: SubscriptionRef.SubscriptionRef<Option.Option<PreparedConnection>>;
    readonly connect: Effect.Effect<void>;
    readonly disconnect: Effect.Effect<void>;
    readonly retryNow: Effect.Effect<void>;
  }
>()("@starter/client-runtime/connection/supervisor/EnvironmentSupervisor") {}

const make = Effect.fn("EnvironmentSupervisor.make")(function* (
  target: PrimaryConnectionTarget,
  options?: EnvironmentSupervisorOptions,
): Effect.fn.Return<
  EnvironmentSupervisor["Service"],
  never,
  | Connectivity.Connectivity
  | ConnectionDriver.ConnectionDriver
  | ConnectionWakeups.ConnectionWakeups
  | Scope.Scope
> {
  yield* Effect.annotateCurrentSpan({
    "environment.id": target.environmentId,
    "environment.label": target.label,
  });

  const connectivity = yield* Connectivity.Connectivity;
  const driver = yield* ConnectionDriver.ConnectionDriver;
  const wakeups = yield* ConnectionWakeups.ConnectionWakeups;
  const hostname = new URL(target.httpBaseUrl).hostname;
  const nearby = answersQuickly(hostname);
  // A loopback host needs no network, so the device reporting offline (often
  // wrongly) never parks it. The report still probes its live session, like
  // any other network change.
  const parksWhenOffline = !isLocalLoopbackHost(hostname);
  const targetNetwork = (network: NetworkStatus): NetworkStatus =>
    network === "offline" && !parksWhenOffline ? "unknown" : network;
  const initialIntent: SupervisorIntent = {
    desired: options?.initiallyDesired ?? false,
    network: targetNetwork(yield* connectivity.status),
  };
  const intent = yield* Ref.make(initialIntent);
  const signals = yield* Queue.unbounded<SupervisorSignal>();
  const resetRetryState = yield* Ref.make(false);
  const probeUnanswered = yield* Ref.make(false);
  const state = yield* SubscriptionRef.make<SupervisorConnectionState>(
    !initialIntent.desired
      ? availableState(initialIntent, 0)
      : initialIntent.network === "offline"
        ? offlineState(initialIntent, 0, 0, null)
        : connectingState(initialIntent, 0, 1, null),
  );
  const session = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(Option.none());
  const prepared = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none());

  const clearLease = Effect.all(
    [setLease(session, Option.none()), setLease(prepared, Option.none())],
    { discard: true },
  );
  const setState = (next: SupervisorConnectionState) =>
    setIfChanged(state, next, sameConnectionState);
  const signal = (next: SupervisorSignal) => Queue.offer(signals, next).pipe(Effect.asVoid);

  // A cause can hold the socket URL and its `wsTicket`, so only redacted attributes are logged.
  const logCause = (message: string, cause: Cause.Cause<unknown>, task?: string) =>
    Effect.logError(message, safeErrorLogAttributes(Cause.squash(cause))).pipe(
      Effect.annotateLogs({
        "environment.id": target.environmentId,
        ...(task === undefined ? {} : { task }),
      }),
    );

  const logUnexpectedFailure = (
    failed: "attempt" | "release" | "loop",
    cause: Cause.Cause<ConnectionAttemptError>,
  ) => {
    const died = cause.reasons.find(Cause.isDieReason);
    if (!died && cause.reasons.some(Cause.isFailReason)) return Effect.void;
    return logCause(
      `Connection ${failed} failed with an unexpected ${died ? "defect" : "interruption"}.`,
      cause,
    );
  };

  // Untraced: it runs per progress event inside the attempt's span.
  const reportProgress = Effect.fnUntraced(function* (
    attempt: number,
    nextGeneration: number,
    lastFailure: ConnectionAttemptError | null,
    progress: ConnectionDriver.ConnectionDriverProgress,
  ) {
    if ("prepared" in progress) yield* setLease(prepared, Option.some(progress.prepared));
    yield* setState(
      connectingState(yield* Ref.get(intent), nextGeneration, attempt, lastFailure, progress.stage),
    );
  });

  const waitForEstablishmentInterrupt = Effect.fnUntraced(function* (ignoreOffline: boolean) {
    // A loopback attempt keeps running through an offline report, so the
    // network returning restarts it in case it stalled meanwhile.
    let deviceOffline = (yield* connectivity.status) === "offline";
    for (;;) {
      const next = yield* Queue.take(signals);
      switch (next._tag) {
        case "DisconnectRequested":
          return false;
        case "RetryRequested":
          // Once the loop has taken this retry's flag, the running attempt is
          // the one the retry asked for.
          if (yield* Ref.get(resetRetryState)) return false;
          break;
        case "NetworkChanged":
          if (parksWhenOffline) {
            if (next.network === "offline" && !ignoreOffline) return false;
          } else if (next.network === "offline") {
            deviceOffline = true;
          } else if (deviceOffline) {
            return true;
          }
          break;
        case "ConnectRequested":
        case "Wakeup":
          break;
      }
    }
  });

  const wakeupProbeTimeout = (reason: ConnectionWakeups.ConnectionWakeup) => {
    switch (reason) {
      case "application-active":
        return CONNECTION_PROBE_TIMEOUT;
      case "network-changed":
        return nearby ? QUICK_CONNECTION_PROBE_TIMEOUT : CONNECTION_PROBE_TIMEOUT;
      case "application-focused":
        return undefined;
    }
  };

  const probeTimeoutFor = (next: ConnectedLeaseSignal): Duration.Input | undefined => {
    switch (next._tag) {
      case "RetryRequested":
        return QUICK_CONNECTION_PROBE_TIMEOUT;
      case "NetworkChanged":
        return next.network === "offline" ? QUICK_CONNECTION_PROBE_TIMEOUT : undefined;
      case "Wakeup":
        return wakeupProbeTimeout(next.reason);
      case "RequestUnanswered":
        return CONNECTION_PROBE_TIMEOUT;
      case "ConnectRequested":
      case "DisconnectRequested":
        return undefined;
    }
  };

  // Ends "silent" when the host answers a fresh request while the socket
  // delivers nothing, as when the OS kills a socket without a close event,
  // and "alive" once the socket delivers a frame. A slow or unreachable host
  // never ends it.
  const awaitSilentSocket = Effect.fn("EnvironmentSupervisor.awaitSilentSocket")(function* (
    lease: ConnectionDriver.ConnectionLease,
  ) {
    const startedAt = yield* Clock.monotonicTimeNanos;
    yield* Effect.sleep(SILENT_SOCKET_CHECK_AFTER);
    const configLoaded = yield* lease.session.initialConfig.pipe(
      Effect.as(true),
      Effect.catchCause(() => Effect.succeed(false)),
    );
    if (!configLoaded) return yield* Effect.never;
    const framesBefore = yield* lease.session.inboundFrames;
    const socketSilent = lease.session.inboundFrames.pipe(
      Effect.map((frames) => frames === framesBefore),
    );
    // The session only counts frames, so a host check slower than the probe
    // deadline would otherwise hide a frame until after the socket is replaced.
    const frameArrives = Effect.sleep(FRAME_CHECK_EVERY).pipe(
      Effect.andThen(socketSilent),
      Effect.repeat({ while: (silent) => silent }),
      Effect.as("alive" as const),
    );
    const hostAnswersWhileSilent = Effect.gen(function* () {
      // A radio still waking up or a stale pooled connection can fail one check.
      while ((yield* driver.checkHost(lease.prepared)) !== "answered") {
        yield* Effect.sleep(SILENT_SOCKET_RECHECK_EVERY);
      }
      if (!nearby) {
        const silentFor = (yield* Clock.monotonicTimeNanos) - startedAt;
        const remaining =
          Duration.toNanosUnsafe(Duration.fromInputUnsafe(REMOTE_SILENT_SOCKET_AFTER)) - silentFor;
        if (remaining > 0n) yield* Effect.sleep(Duration.nanos(remaining));
      }
      return (yield* socketSilent) ? ("silent" as const) : ("alive" as const);
    });
    return yield* Effect.race(hostAnswersWhileSilent, frameArrives);
  });

  // Returning to the app, an explicit retry, and the network reporting offline
  // all probe the live session instead of replacing it, so a healthy socket is
  // not torn down. Resolves `true` when the socket must be replaced at once.
  const monitorConnectedLease = Effect.fnUntraced(function* (
    lease: ConnectionDriver.ConnectionLease,
  ) {
    // A probe answers an explicit retry here, so the retry must not also reset
    // the backoff of a later, unrelated failure.
    const takeSignal = Queue.take(signals).pipe(
      Effect.tap((next) =>
        next._tag === "RetryRequested" ? Ref.set(resetRetryState, false) : Effect.void,
      ),
    );
    // Ends once a request sent before one check still has no frame after the
    // next, so an idle socket is never checked.
    const requestUnanswered = Effect.gen(function* () {
      let awaitingAtFrames: number | undefined;
      for (;;) {
        yield* Effect.sleep(UNANSWERED_REQUEST_CHECK_EVERY);
        const frames = yield* lease.session.inboundFrames;
        if (awaitingAtFrames === frames) return { _tag: "RequestUnanswered" } as const;
        awaitingAtFrames = (yield* lease.session.awaitingReply) ? frames : undefined;
      }
    });
    for (;;) {
      const next: ConnectedLeaseSignal = yield* Effect.raceFirst(takeSignal, requestUnanswered);
      if (next._tag === "DisconnectRequested") return false;
      const probeTimeout = probeTimeoutFor(next);
      if (probeTimeout === undefined) continue;

      yield* Ref.set(probeUnanswered, true);
      // Scoped to the attempt, so a monitor that ends the attempt does not wait
      // the second a dead socket takes to acknowledge the probe's interrupt.
      let probe = yield* Effect.forkScoped(lease.session.probe);
      // A busy server can miss one foreground probe while the socket is still
      // healthy, so the first miss asks again and only the follow-up's miss
      // replaces the session.
      let toleratesMiss = isForegroundProbe(next);
      let silentSocket: Fiber.Fiber<"silent" | "alive"> | undefined;
      // A signal during a running check needs a fresh check only if the
      // running one sees a frame.
      let recheck = false;
      const startSilentSocketCheck = Effect.gen(function* () {
        silentSocket = yield* Effect.forkChild(awaitSilentSocket(lease));
        recheck = false;
      });
      // A foreground probe allows a busy host 15 seconds, and a busy host can
      // answer a fresh request before a queued probe.
      const armSilentSocketCheck = Effect.fnUntraced(function* (signal: ConnectedLeaseSignal) {
        if (isForegroundProbe(signal)) return;
        if (silentSocket !== undefined) {
          recheck = true;
          return;
        }
        yield* startSilentSocketCheck;
      });
      yield* armSilentSocketCheck(next);
      const stopSilentSocketCheck = Effect.suspend(() =>
        silentSocket ? Fiber.interrupt(silentSocket) : Effect.void,
      );
      let deadline =
        (yield* Clock.monotonicTimeNanos) +
        Duration.toNanosUnsafe(Duration.fromInputUnsafe(probeTimeout));
      for (;;) {
        const remaining = deadline - (yield* Clock.monotonicTimeNanos);
        const probeEvent = yield* Effect.raceAllFirst([
          Fiber.await(probe).pipe(
            Effect.map((exit) => ({ _tag: "ProbeCompleted" as const, exit })),
          ),
          takeSignal.pipe(Effect.map((signal) => ({ _tag: "Signal" as const, signal }))),
          Effect.sleep(Duration.nanos(remaining > 0n ? remaining : 0n)).pipe(
            Effect.as({ _tag: "TimedOut" as const }),
          ),
          (silentSocket ? Fiber.join(silentSocket) : Effect.never).pipe(
            Effect.map((check) =>
              check === "silent"
                ? { _tag: "SocketSilent" as const }
                : { _tag: "SocketAlive" as const },
            ),
          ),
        ]);
        switch (probeEvent._tag) {
          case "SocketAlive":
            silentSocket = undefined;
            if (recheck) yield* startSilentSocketCheck;
            continue;
          case "SocketSilent":
            // The host is reachable, so replace the socket at once, even while
            // the network reports offline.
            return true;
          case "TimedOut":
            if (toleratesMiss) {
              toleratesMiss = false;
              yield* Fiber.interrupt(probe);
              probe = yield* Effect.forkScoped(lease.session.probe);
              deadline =
                (yield* Clock.monotonicTimeNanos) +
                Duration.toNanosUnsafe(Duration.fromInputUnsafe(probeTimeout));
              continue;
            }
            yield* stopSilentSocketCheck;
            return yield* new ConnectionTransientError({
              reason: "timeout",
              detail: `${target.label} did not respond to a connection health check.`,
            });
          case "ProbeCompleted":
            yield* stopSilentSocketCheck;
            if (Exit.isSuccess(probeEvent.exit)) yield* Ref.set(probeUnanswered, false);
            yield* probeEvent.exit;
            break;
          case "Signal": {
            if (probeEvent.signal._tag === "DisconnectRequested") {
              yield* stopSilentSocketCheck;
              return false;
            }
            const signalTimeout = probeTimeoutFor(probeEvent.signal);
            if (signalTimeout !== undefined) {
              // A retry or network signal wants a definite answer, even when its
              // own deadline lands after the foreground one.
              if (!isForegroundProbe(probeEvent.signal)) toleratesMiss = false;
              yield* armSilentSocketCheck(probeEvent.signal);
              const signalDeadline =
                (yield* Clock.monotonicTimeNanos) +
                Duration.toNanosUnsafe(Duration.fromInputUnsafe(signalTimeout));
              if (signalDeadline < deadline) deadline = signalDeadline;
            }
            continue;
          }
        }
        break;
      }
    }
  });

  // Advanced as a session goes live and kept across loop restarts, so no two sessions share one.
  let generation = 0;
  const runAttempt = Effect.fnUntraced(function* (
    attempt: number,
    nextGeneration: number,
    lastFailure: ConnectionAttemptError | null,
    ignoreOffline: boolean,
  ) {
    yield* setLease(prepared, Option.none());
    const synchronized = yield* Ref.make(0);
    const establishment = yield* Effect.raceAllFirst([
      Effect.exit(
        driver.connect(target, (progress) =>
          (progress.stage === "synchronizing" ? Ref.set(synchronized, 1) : Effect.void).pipe(
            Effect.andThen(reportProgress(attempt, nextGeneration, lastFailure, progress)),
          ),
        ),
      ).pipe(Effect.map((exit): EstablishmentEvent => ({ _tag: "Completed", exit }))),
      waitForEstablishmentInterrupt(ignoreOffline).pipe(
        Effect.map((resetRetry): EstablishmentEvent => ({ _tag: "Interrupted", resetRetry })),
      ),
      // Setup has its own budget, and a socket that reached synchronizing
      // adds a snapshot budget so a large first snapshot is not cut off.
      Effect.gen(function* () {
        let spent = 0n;
        for (;;) {
          const remaining =
            Duration.toNanosUnsafe(establishmentTimeout) +
            BigInt(yield* Ref.get(synchronized)) * Duration.toNanosUnsafe(synchronizationTimeout) -
            spent;
          if (remaining <= 0n) return { _tag: "TimedOut" } as const satisfies EstablishmentEvent;
          const sleptFrom = yield* Clock.monotonicTimeNanos;
          yield* Effect.sleep(Duration.nanos(remaining));
          spent += (yield* Clock.monotonicTimeNanos) - sleptFrom;
        }
      }),
    ]);

    if (establishment._tag === "Interrupted") {
      return {
        _tag: "Interrupted",
        established: false,
        stable: false,
        resetRetry: establishment.resetRetry,
      } satisfies AttemptOutcome;
    }
    if (establishment._tag === "TimedOut") {
      return {
        _tag: "Failure",
        established: false,
        stable: false,
        error: new ConnectionTransientError({
          reason: "timeout",
          detail: `${target.label} did not respond during connection setup.`,
        }),
      } satisfies AttemptOutcome;
    }
    if (Exit.isFailure(establishment.exit)) {
      yield* logUnexpectedFailure("attempt", establishment.exit.cause);
      return failureFromCause(target, establishment.exit.cause, false, false);
    }

    const lease = establishment.exit.value;
    const currentIntent = yield* Ref.get(intent);
    if (!currentIntent.desired || (currentIntent.network === "offline" && !ignoreOffline)) {
      return {
        _tag: "Interrupted",
        established: false,
        stable: false,
        resetRetry: false,
      } satisfies AttemptOutcome;
    }

    const connectedAt = yield* Clock.currentTimeMillis;
    generation = nextGeneration;
    yield* setLease(prepared, Option.some(lease.prepared));
    yield* setLease(session, Option.some(lease.session));
    yield* setState({
      desired: true,
      network: currentIntent.network,
      phase: "connected",
      stage: null,
      attempt,
      generation: nextGeneration,
      lastFailure: null,
      retryAt: null,
    });

    const connectedExit = yield* Effect.raceFirst(
      lease.session.closed,
      monitorConnectedLease(lease),
    ).pipe(Effect.exit);
    const stable = (yield* Clock.currentTimeMillis) - connectedAt >= BACKOFF_RESET_AFTER_MS;
    if (Exit.isSuccess(connectedExit)) {
      return {
        _tag: "Interrupted",
        established: true,
        stable,
        resetRetry: connectedExit.value,
      } satisfies AttemptOutcome;
    }
    yield* logUnexpectedFailure("attempt", connectedExit.cause);
    return failureFromCause(target, connectedExit.cause, true, stable);
  }, Effect.ensuring(clearLease));

  const waitForRetrySignal = (delayMs: number) =>
    // @effect-diagnostics-next-line raceFirstWithSleepToTimeout:off - the sleep is the retry delay (false), not a timeout around the signal wait
    Effect.raceFirst(
      Effect.sleep(delayMs).pipe(Effect.as(false)),
      Queue.take(signals).pipe(
        Effect.map(
          (next) => next._tag === "Wakeup" && ConnectionWakeups.resetsRetryBackoff(next.reason),
        ),
      ),
    );

  const waitForSignal = Queue.take(signals).pipe(
    Effect.map(
      (next) => next._tag === "Wakeup" && ConnectionWakeups.resetsRetryBackoff(next.reason),
    ),
  );

  const run = Effect.fnUntraced(function* () {
    let failureCount = 0;
    let latestFailure: ConnectionAttemptError | null = null;

    for (;;) {
      const retryRequested = yield* Ref.getAndSet(resetRetryState, false);
      if (retryRequested) {
        failureCount = 0;
        latestFailure = null;
      }
      const currentIntent = yield* Ref.get(intent);
      if (!currentIntent.desired) {
        failureCount = 0;
        latestFailure = null;
        yield* clearLease;
        yield* setState(availableState(currentIntent, generation));
        yield* waitForSignal;
        continue;
      }
      // The platform's offline report can stay wrong after the network is back,
      // so an explicit retry still tries instead of waiting for it to change.
      if (currentIntent.network === "offline" && !retryRequested) {
        yield* clearLease;
        yield* setState(offlineState(currentIntent, generation, failureCount + 1, latestFailure));
        if (yield* waitForSignal) failureCount = 0;
        continue;
      }

      const attempt = failureCount + 1;
      const nextGeneration = generation + 1;
      const outcome: AttemptOutcome = yield* Effect.acquireUseRelease(
        Scope.make(),
        (scope) =>
          runAttempt(attempt, nextGeneration, latestFailure, retryRequested).pipe(
            Scope.provide(scope),
            Effect.catchCause((cause) =>
              logUnexpectedFailure("attempt", cause).pipe(
                Effect.as(failureFromCause(target, cause, generation === nextGeneration, false)),
              ),
            ),
          ),
        (scope, exit) =>
          Scope.close(scope, exit).pipe(
            Effect.catchCause((cause) => logUnexpectedFailure("release", cause)),
          ),
      );
      const failedProbe = yield* Ref.getAndSet(probeUnanswered, false);
      if (outcome.established) {
        // A session came up, so no earlier failure describes the connection.
        // Losing a live session is not a failed connection either: its
        // replacement reports no failure until it fails itself.
        latestFailure = null;
        if (outcome.stable) failureCount = 0;
      }
      if (outcome._tag === "Interrupted") {
        if (outcome.resetRetry) failureCount = 0;
        continue;
      }

      const error = outcome.error;
      if (!outcome.established) latestFailure = error;
      if (error._tag === "ConnectionBlockedError") {
        const blockedIntent = yield* Ref.get(intent);
        yield* setState({
          desired: blockedIntent.desired,
          network: blockedIntent.network,
          phase: "blocked",
          stage: null,
          attempt,
          generation,
          lastFailure: error,
          retryAt: null,
        });
        if (yield* waitForSignal) failureCount = 0;
        continue;
      }

      if (failedProbe) {
        failureCount = 0;
        yield* setState(connectingState(yield* Ref.get(intent), generation, 1, latestFailure));
        continue;
      }

      // The first loss of a live session retries almost at once; the ladder
      // still counts it, so a host that keeps dropping sessions backs off.
      const firstLoss = outcome.established && failureCount === 0;
      failureCount += 1;
      // The loop waits out an offline report before it tries again, so a
      // backoff would only delay that wait.
      if ((yield* Ref.get(intent)).network === "offline") continue;
      const delayMs = firstLoss
        ? Math.round(SESSION_LOSS_RETRY_DELAY_MS * (0.5 + (yield* Random.next) / 2))
        : retryDelayMs(failureCount - 1, yield* Random.next);
      const failedIntent = yield* Ref.get(intent);
      yield* setState({
        desired: failedIntent.desired,
        network: failedIntent.network,
        phase: "backoff",
        stage: null,
        attempt,
        generation,
        lastFailure: latestFailure,
        retryAt: (yield* Clock.currentTimeMillis) + delayMs,
      });
      if (yield* waitForRetrySignal(delayMs)) failureCount = 0;
    }
  });

  // Registered before the fibers below so closing the scope interrupts them first.
  // A loop still running when the queue shuts down would report that as a failure.
  yield* Effect.addFinalizer(() => Queue.shutdown(signals).pipe(Effect.andThen(clearLease)));
  // A defect in a background listener would otherwise end it for good, silently.
  // Untraced: a span here would stay open for the supervisor's whole lifetime.
  const keepRunning = Effect.fnUntraced(
    function* (task: string, effect: Effect.Effect<void>, onRestart?: Effect.Effect<void>) {
      let current = effect;
      for (;;) {
        const exit = yield* Effect.exit(current);
        if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return yield* exit;
        yield* logCause("Connection supervisor task failed; restarting it.", exit.cause, task);
        yield* Effect.sleep(RETRY_BASE_DELAY_MS);
        current = onRestart ? onRestart.pipe(Effect.andThen(effect)) : effect;
      }
    },
    (self) => Effect.forkScoped(self),
  );

  const applyNetwork = (network: NetworkStatus) =>
    Ref.modify(intent, (current) => {
      const next = targetNetwork(network);
      return current.network === next
        ? [false, current]
        : ([true, { ...current, network: next }] as const);
    }).pipe(
      Effect.flatMap((changed) =>
        changed
          ? SubscriptionRef.update(state, (current) => ({
              ...current,
              network: targetNetwork(network),
            })).pipe(Effect.andThen(signal({ _tag: "NetworkChanged", network })))
          : Effect.void,
      ),
    );
  // A restarted listener may have missed changes while it was down.
  yield* keepRunning(
    "network-listener",
    connectivity.changes.pipe(Stream.runForEach(applyNetwork)),
    connectivity.status.pipe(Effect.flatMap(applyNetwork)),
  );
  yield* keepRunning(
    "wakeup-listener",
    wakeups.changes.pipe(
      Stream.filter(ConnectionWakeups.reachesConnectionSupervisor),
      Stream.runForEach((reason) => signal({ _tag: "Wakeup", reason })),
    ),
  );
  // A restarted loop has forgotten its retry ladder, so it waits out the
  // ladder's ceiling unless a signal cuts the wait short.
  yield* run().pipe(
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        yield* logUnexpectedFailure("loop", cause);
        const currentIntent = yield* Ref.get(intent);
        yield* setState(
          !currentIntent.desired
            ? availableState(currentIntent, generation)
            : currentIntent.network === "offline"
              ? offlineState(currentIntent, generation, 1, unexpectedFailure(target))
              : {
                  desired: true,
                  network: currentIntent.network,
                  phase: "backoff",
                  stage: null,
                  attempt: 1,
                  generation,
                  lastFailure: unexpectedFailure(target),
                  retryAt: (yield* Clock.currentTimeMillis) + RETRY_MAX_DELAY_MS,
                },
        );
        yield* waitForRetrySignal(RETRY_MAX_DELAY_MS);
      }),
    ),
    Effect.forever,
    Effect.forkScoped,
  );

  const connect = Ref.update(intent, (current) => ({ ...current, desired: true })).pipe(
    Effect.andThen(signal({ _tag: "ConnectRequested" })),
    Effect.withSpan("EnvironmentSupervisor.connect"),
  );
  const disconnect = Ref.update(intent, (current) => ({ ...current, desired: false })).pipe(
    Effect.andThen(signal({ _tag: "DisconnectRequested" })),
    Effect.withSpan("EnvironmentSupervisor.disconnect"),
  );
  const retryNow = Ref.set(resetRetryState, true).pipe(
    Effect.andThen(signal({ _tag: "RetryRequested" })),
    Effect.withSpan("EnvironmentSupervisor.retryNow"),
  );

  return EnvironmentSupervisor.of({
    target,
    state,
    session,
    prepared,
    connect,
    disconnect,
    retryNow,
  });
});

export const layer = (target: PrimaryConnectionTarget, options?: EnvironmentSupervisorOptions) =>
  Layer.effect(EnvironmentSupervisor, make(target, options));
