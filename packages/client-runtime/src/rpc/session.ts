import {
  type ServerConfig,
  PROTOCOL_VERSION_QUERY_PARAM,
  STARTER_PROTOCOL_VERSION,
  WS_METHODS,
  type WsRpcGroup,
} from "@starter/contracts";
import {
  DEFAULT_SOCKET_ACK_WINDOW,
  joinSocketFrameParts,
  SOCKET_ACK_WINDOW_QUERY_PARAM,
  SOCKET_FRAME_PARTS_QUERY_PARAM,
} from "@starter/shared/socketFrameParts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import {
  type ConnectionAttemptError,
  ConnectionBlockedError,
  ConnectionTransientError,
  environmentMismatchError,
  type PreparedConnection,
} from "../connection/model.ts";
import { makeWsRpcProtocolClient, PING_TIMEOUT, type WsRpcProtocolClient } from "./protocol.ts";

const SOCKET_OPEN_TIMEOUT = "15 seconds";
const DEFAULT_PING_INTERVAL = Duration.seconds(5);
const CLIENT_PING_FRAME = '{"_tag":"Ping"}';
const PING_TIMEOUT_DURATION = Duration.fromInputUnsafe(PING_TIMEOUT);
const PING_TIMEOUT_SECONDS = Duration.toSeconds(PING_TIMEOUT_DURATION);

const minBigInt = (a: bigint, b: bigint) => (a < b ? a : b);
const maxBigInt = (a: bigint, b: bigint) => (a > b ? a : b);

/**
 * Sends a Ping only after `pingInterval` without an inbound frame, and arms the
 * timeout only once a Ping went out, so a busy socket is never pinged and a
 * throttled background timer never times out a socket it did not probe.
 */
function withIdleOnlyClientPings(
  socket: Socket.Socket,
  clock: Clock.Clock,
  options: {
    readonly pingInterval: Duration.Duration;
    readonly pingTimeout: Duration.Duration;
    readonly onPingTimeout: () => void;
  },
): Socket.Socket {
  // A zero interval would ping in a tight loop, and an infinite one cannot be scheduled.
  if (!Duration.isFinite(options.pingInterval) || Duration.toMillis(options.pingInterval) <= 0) {
    return socket;
  }
  const intervalNanos = Duration.toNanosUnsafe(options.pingInterval);
  const timeoutNanos = Duration.toNanosUnsafe(options.pingTimeout);
  const probeReplyWindowNanos = minBigInt(intervalNanos, timeoutNanos);
  return Socket.make({
    reader: Effect.gen(function* () {
      const reader = yield* socket.reader;
      const writer = yield* socket.writer;
      const timedOut = yield* Deferred.make<never, Socket.SocketError>();
      let lastInboundNanos = clock.monotonicTimeNanosUnsafe();
      let firstPingSentNanos: bigint | undefined;
      let lastPingSentNanos: bigint | undefined;

      const pingLoop = Effect.gen(function* () {
        for (;;) {
          const now = clock.monotonicTimeNanosUnsafe();
          if (firstPingSentNanos !== undefined) {
            const timeoutAt = maxBigInt(
              lastInboundNanos + timeoutNanos,
              firstPingSentNanos + probeReplyWindowNanos,
            );
            if (now >= timeoutAt) {
              yield* Deferred.fail(
                timedOut,
                new Socket.SocketError({
                  reason: new Socket.SocketReadError({ cause: new Error("ping timeout") }),
                }),
              );
              return;
            }
            const nextPingAt = (lastPingSentNanos ?? firstPingSentNanos) + intervalNanos;
            if (now >= nextPingAt) {
              lastPingSentNanos = now;
              yield* writer.write(CLIENT_PING_FRAME).pipe(Effect.ignore);
              continue;
            }
            yield* Effect.sleep(Duration.nanos(minBigInt(timeoutAt, nextPingAt) - now));
            continue;
          }

          const nextPingAt = lastInboundNanos + intervalNanos;
          if (now < nextPingAt) {
            yield* Effect.sleep(Duration.nanos(nextPingAt - now));
            continue;
          }
          firstPingSentNanos = now;
          lastPingSentNanos = now;
          yield* writer.write(CLIENT_PING_FRAME).pipe(Effect.ignore);
        }
      });

      yield* Effect.forkScoped(pingLoop);

      return {
        upgrade: reader.upgrade,
        pull: Effect.raceFirst(
          Effect.tap(reader.pull, () =>
            Effect.sync(() => {
              lastInboundNanos = clock.monotonicTimeNanosUnsafe();
              firstPingSentNanos = undefined;
              lastPingSentNanos = undefined;
            }),
          ),
          Deferred.await(timedOut).pipe(Effect.tapError(() => Effect.sync(options.onPingTimeout))),
        ),
      };
    }),
    writer: socket.writer,
  });
}

type WsRpcs = RpcGroup.Rpcs<typeof WsRpcGroup>;
type ServerConfigSubscriptionError =
  | Rpc.ErrorExit<Rpc.ExtractTag<WsRpcs, typeof WS_METHODS.subscribeServerConfig>>
  | RpcClientError.RpcClientError;
type ProbeError = Effect.Error<ReturnType<WsRpcProtocolClient[typeof WS_METHODS.serverProbe]>>;

export interface RpcSession {
  readonly client: WsRpcProtocolClient;
  readonly initialConfig: Effect.Effect<ServerConfig, ConnectionAttemptError>;
  readonly ready: Effect.Effect<void, ConnectionAttemptError>;
  readonly probe: Effect.Effect<void, ConnectionAttemptError>;
  /** Frames received so far: proof the socket is alive that needs no reply. */
  readonly inboundFrames: Effect.Effect<number>;
  /** Whether a request went out after the last frame came in. */
  readonly awaitingReply: Effect.Effect<boolean>;
  readonly closed: Effect.Effect<never, ConnectionAttemptError>;
}

export interface RpcSessionOptions {
  readonly pingInterval?: Duration.Input;
}

export class RpcSessionFactory extends Context.Service<
  RpcSessionFactory,
  {
    readonly connect: (
      connection: PreparedConnection,
    ) => Effect.Effect<RpcSession, ConnectionAttemptError, Scope.Scope>;
  }
>()("@starter/client-runtime/rpc/session/RpcSessionFactory") {}

const isSocketErrorReason = Schema.is(Socket.SocketErrorReason);

function mapSessionRpcError(
  error: ServerConfigSubscriptionError | ProbeError | ConnectionAttemptError,
  socketFailure: () => ConnectionTransientError,
): ConnectionAttemptError {
  switch (error._tag) {
    case "ConnectionBlockedError":
    case "ConnectionTransientError":
      return error;
    case "EnvironmentAuthorizationError":
      return new ConnectionBlockedError({ reason: "permission", detail: error.message });
    case "RpcClientError":
      return isSocketErrorReason(error.reason)
        ? socketFailure()
        : new ConnectionTransientError({ reason: "transport", detail: error.message });
  }
}

const make = Effect.fn("RpcSessionFactory.make")(function* (options: RpcSessionOptions = {}) {
  const webSocketConstructor = yield* Socket.WebSocketConstructor;
  const pingInterval =
    options.pingInterval === undefined
      ? DEFAULT_PING_INTERVAL
      : Duration.fromInputUnsafe(options.pingInterval);

  const connect = Effect.fnUntraced(function* (connection: PreparedConnection) {
    yield* Effect.annotateCurrentSpan({ "connection.environment.id": connection.environmentId });

    const connected = yield* Deferred.make<void>();
    const disconnected = yield* Deferred.make<never, ConnectionTransientError>();
    let pingTimedOut = false;
    const socketFailure = () =>
      new ConnectionTransientError({
        reason: "transport",
        detail: !Deferred.isDoneUnsafe(connected)
          ? `${connection.label} could not establish a WebSocket connection.`
          : pingTimedOut
            ? `${connection.label} stopped responding for ${PING_TIMEOUT_SECONDS}s. It may be overloaded, asleep, or off the network.`
            : `${connection.label} disconnected.`,
      });
    const mapRpcError = (error: Parameters<typeof mapSessionRpcError>[0]) =>
      mapSessionRpcError(error, socketFailure);

    // The socket asks the server for this window, so the server holds back
    // only after this many unacknowledged chunks.
    const ackWindow = DEFAULT_SOCKET_ACK_WINDOW;
    const ackedChunksByRequest = new Map<string, number>();
    const hooks = RpcClient.ConnectionHooks.of({
      onConnect: Deferred.succeed(connected, undefined).pipe(Effect.asVoid),
      onDisconnect: Effect.suspend(() => {
        ackedChunksByRequest.clear();
        return Deferred.fail(disconnected, socketFailure());
      }).pipe(Effect.asVoid),
    });
    // The protocol never reopens its socket, so every frame counted here came
    // from this session's one socket.
    let inboundFrames = 0;
    let awaitingReply = false;
    const countingWebSocketConstructor: typeof webSocketConstructor = (url, protocols) => {
      const socket = webSocketConstructor(url, protocols);
      socket.addEventListener("message", () => {
        inboundFrames += 1;
        awaitingReply = false;
      });
      return socket;
    };
    const socketUrl = new URL(connection.socketUrl);
    socketUrl.searchParams.set(PROTOCOL_VERSION_QUERY_PARAM, String(STARTER_PROTOCOL_VERSION));
    socketUrl.searchParams.set(SOCKET_FRAME_PARTS_QUERY_PARAM, "1");
    socketUrl.searchParams.set(SOCKET_ACK_WINDOW_QUERY_PARAM, String(ackWindow));
    const layerSocket = Layer.effect(
      Socket.Socket,
      Effect.gen(function* () {
        const clock = yield* Clock.Clock;
        const socket = joinSocketFrameParts(yield* Effect.service(Socket.Socket));
        return withIdleOnlyClientPings(socket, clock, {
          pingInterval,
          pingTimeout: PING_TIMEOUT_DURATION,
          onPingTimeout: () => {
            pingTimedOut = true;
          },
        });
      }),
    ).pipe(
      Layer.provide(
        Socket.layerWebSocket(socketUrl.toString(), { openTimeout: SOCKET_OPEN_TIMEOUT }),
      ),
      Layer.provide(Layer.succeed(Socket.WebSocketConstructor, countingWebSocketConstructor)),
    );
    const layerProtocol = Layer.effect(
      RpcClient.Protocol,
      RpcClient.makeProtocolSocket({
        // Owned by withIdleOnlyClientPings so idle suppression never arms a stale timeout.
        pingInterval: Duration.infinity,
        pingTimeout: Duration.infinity,
        retryTransientErrors: false,
        retryPolicy: Schedule.recurs(0),
      }).pipe(
        Effect.map((protocol) => ({
          ...protocol,
          run: (clientId, handle) =>
            protocol.run(clientId, (message) =>
              Effect.suspend(() => {
                if (message._tag === "Chunk") {
                  const id = String(message.requestId);
                  if (!ackedChunksByRequest.has(id)) ackedChunksByRequest.set(id, 0);
                } else if (message._tag === "Exit") {
                  ackedChunksByRequest.delete(String(message.requestId));
                } else if (message._tag === "Defect" || message._tag === "ClientProtocolError") {
                  ackedChunksByRequest.clear();
                }
                return handle(message);
              }),
            ),
          send: (clientId, request, transferables) =>
            Effect.suspend(() => {
              if (request._tag === "Request") {
                awaitingReply = true;
                const id = String(request.id);
                return protocol
                  .send(clientId, request, transferables)
                  .pipe(Effect.onError(() => Effect.sync(() => ackedChunksByRequest.delete(id))));
              }
              if (request._tag === "Interrupt") {
                ackedChunksByRequest.delete(String(request.requestId));
              }
              // Teardown sends an interrupt per open stream, and a write to a
              // closed socket waits out the client's 1s interrupt timeout.
              if (Deferred.isDoneUnsafe(disconnected)) return Effect.void;
              if (request._tag === "Ack") {
                const id = String(request.requestId);
                const ackedChunks = ackedChunksByRequest.get(id);
                if (ackedChunks === undefined) return Effect.void;
                const nextAckedChunks = ackedChunks + 1;
                if (nextAckedChunks < ackWindow) {
                  ackedChunksByRequest.set(id, nextAckedChunks);
                  return Effect.void;
                }
                ackedChunksByRequest.set(id, 0);
              }
              return protocol.send(clientId, request, transferables);
            }),
        })),
      ),
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          layerSocket,
          RpcSerialization.layerJson,
          Layer.succeed(RpcClient.ConnectionHooks, hooks),
        ),
      ),
    );
    const protocolContext = yield* Layer.build(layerProtocol).pipe(
      Effect.withSpan("environment.websocket.connect"),
    );
    const protocolClient = yield* makeWsRpcProtocolClient.pipe(Effect.provide(protocolContext));

    const initialConfigDeferred = yield* Deferred.make<ServerConfig>();
    const configSubscriptionClosed = yield* Deferred.make<never, ConnectionAttemptError>();
    const configSubscriptionEndedError = new ConnectionTransientError({
      reason: "remote-unavailable",
      detail: `${connection.label} config subscription ended.`,
    });
    // An interrupt while the session is not closing came from the server; it ends the subscription.
    let closingSession = false;

    const serverConfigSource = protocolClient[WS_METHODS.subscribeServerConfig]({}).pipe(
      Stream.runForEach((event) => Deferred.succeed(initialConfigDeferred, event.config)),
      // An unreadable first snapshot means the versions are incompatible. A later
      // unreadable event ends the session, and the reconnect's snapshot decides.
      Effect.catchDefect((defect) =>
        Schema.isSchemaError(defect)
          ? Effect.logWarning("Server configuration failed to decode.", {
              environmentId: connection.environmentId,
              issue: defect.message,
            }).pipe(
              Effect.andThen(
                Effect.fail(
                  Deferred.isDoneUnsafe(initialConfigDeferred)
                    ? new ConnectionTransientError({
                        reason: "remote-unavailable",
                        detail: `${connection.label} sent a server configuration this client could not read.`,
                      })
                    : new ConnectionBlockedError({
                        reason: "unsupported",
                        detail: `${connection.label} sent an incompatible server configuration. Update the app and the server to the same release.`,
                      }),
                ),
              ),
            )
          : Effect.die(defect),
      ),
      Effect.onExit((exit) => {
        if (Exit.isSuccess(exit) || (Cause.hasInterruptsOnly(exit.cause) && !closingSession)) {
          return Deferred.fail(configSubscriptionClosed, configSubscriptionEndedError);
        }
        if (Cause.hasInterruptsOnly(exit.cause)) return Effect.void;
        return Deferred.failCause(configSubscriptionClosed, Cause.map(exit.cause, mapRpcError));
      }),
    );
    yield* serverConfigSource.pipe(Effect.forkScoped);
    // Finalizers run in reverse, so this is set before the fork above is interrupted.
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        closingSession = true;
      }),
    );

    const initialConfig = Effect.raceFirst(
      Deferred.await(initialConfigDeferred),
      Deferred.await(configSubscriptionClosed),
    ).pipe(
      Effect.filterOrElse(
        (config) => config.environment.environmentId === connection.environmentId,
        (config) =>
          environmentMismatchError({
            expected: connection.environmentId,
            actual: config.environment.environmentId,
          }),
      ),
      Effect.withSpan("environment.initialSync"),
    );

    const probe = initialConfig.pipe(
      Effect.andThen(protocolClient[WS_METHODS.serverProbe]({})),
      Effect.mapError(mapRpcError),
      Effect.asVoid,
      Effect.withSpan("RpcSession.probe"),
    );

    return {
      client: protocolClient,
      initialConfig,
      ready: Effect.asVoid(initialConfig),
      probe,
      inboundFrames: Effect.sync(() => inboundFrames),
      awaitingReply: Effect.sync(() => awaitingReply),
      // The config stream also fails on disconnect, and only it can report a decode failure.
      closed: Deferred.await(configSubscriptionClosed),
    } satisfies RpcSession;
  });

  return RpcSessionFactory.of({ connect });
});

export const layer = (options: RpcSessionOptions = {}) =>
  Layer.effect(RpcSessionFactory, make(options));
