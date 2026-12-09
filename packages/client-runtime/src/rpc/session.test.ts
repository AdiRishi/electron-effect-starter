import {
  type NotesStreamEvent,
  ServerConfig,
  STARTER_PROTOCOL_VERSION,
  WS_METHODS,
} from "@starter/contracts";
import { DEFAULT_SOCKET_ACK_WINDOW, splitSocketFrame } from "@starter/shared/socketFrameParts";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Socket from "effect/socket/Socket";
import * as TestClock from "effect/testing/TestClock";

import { preparedFor, SERVER_CONFIG, TARGET } from "../testing/fixtures.ts";
import * as RpcSession from "./session.ts";

type SocketEventType = "open" | "message" | "close" | "error";
type SocketEvent = {
  readonly type: SocketEventType;
  readonly code?: number;
  readonly data?: unknown;
  readonly reason?: string;
};
type SocketListener = (event: SocketEvent) => void;

class TestWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = TestWebSocket.CONNECTING;
  readonly sent: Array<string> = [];
  private readonly listeners = new Map<SocketEventType, Set<SocketListener>>();

  readonly url: string;
  readonly sentChanges: Queue.Queue<void>;

  constructor(url: string, sentChanges: Queue.Queue<void>) {
    this.url = url;
    this.sentChanges = sentChanges;
  }

  addEventListener(type: SocketEventType, listener: SocketListener) {
    const listeners = this.listeners.get(type) ?? new Set<SocketListener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: SocketEventType, listener: SocketListener) {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string) {
    this.sent.push(data);
    Queue.offerUnsafe(this.sentChanges, undefined);
  }

  close(code = 1000, reason = "") {
    if (this.readyState === TestWebSocket.CLOSED) return;
    this.readyState = TestWebSocket.CLOSED;
    this.emit("close", { type: "close", code, reason });
  }

  open() {
    this.readyState = TestWebSocket.OPEN;
    this.emit("open", { type: "open" });
  }

  serverMessage(data: string) {
    this.emit("message", { type: "message", data });
  }

  private emit(type: SocketEventType, event: SocketEvent) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

const PREPARED = preparedFor(TARGET);
const CLIENT_PING = '{"_tag":"Ping"}';
const SERVER_PONG = '{"_tag":"Pong"}';

const RpcRequest = Schema.TaggedStruct("Request", {
  id: Schema.Union([Schema.String, Schema.Number]),
  tag: Schema.String,
  payload: Schema.Unknown,
});
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const isRpcRequest = Schema.is(RpcRequest);
const RpcAck = Schema.TaggedStruct("Ack", {
  requestId: Schema.Union([Schema.String, Schema.Number]),
});
const isRpcAck = Schema.is(RpcAck);
const encodeServerConfig = Schema.encodeSync(ServerConfig);

const makeFactory = Effect.fn("TestRpcSessionFactory.make")(function* (
  options: RpcSession.RpcSessionOptions = {},
) {
  const sentChanges = yield* Queue.unbounded<void>();
  const sockets = yield* Queue.unbounded<TestWebSocket>();
  const constructor = Layer.succeed(Socket.WebSocketConstructor, (url) => {
    const socket = new TestWebSocket(url, sentChanges);
    Queue.offerUnsafe(sockets, socket);
    // The session uses only the listener, send, close and readyState members.
    return socket as unknown as globalThis.WebSocket;
  });
  const factory = yield* RpcSession.RpcSessionFactory.pipe(
    Effect.provide(RpcSession.layer(options).pipe(Layer.provide(constructor))),
  );
  return { factory, sockets };
});

const awaitRequest = Effect.fn("TestRpcSessionFactory.awaitRequest")(function* (
  socket: TestWebSocket,
  index: number,
) {
  for (;;) {
    const request = socket.sent.map((message) => decodeJson(message)).filter(isRpcRequest)[index];
    if (request) return request;
    yield* Queue.take(socket.sentChanges);
  }
});

const configSnapshotFrame = (
  requestId: string | number,
  config: unknown = encodeServerConfig(SERVER_CONFIG),
) =>
  encodeJson({
    _tag: "Chunk",
    requestId,
    values: [{ version: 1, type: "snapshot", config }],
  });

const connectReady = Effect.fn("TestRpcSessionFactory.connectReady")(function* (
  options: RpcSession.RpcSessionOptions = {},
) {
  const { factory, sockets } = yield* makeFactory(options);
  const session = yield* factory.connect(PREPARED);
  const ready = yield* Effect.forkChild(session.ready);
  const socket = yield* Queue.take(sockets);
  socket.open();
  const configRequest = yield* awaitRequest(socket, 0);
  socket.serverMessage(configSnapshotFrame(configRequest.id));
  yield* Fiber.join(ready);
  yield* TestClock.adjust(0);
  return { session, socket };
});

const sentPings = (socket: TestWebSocket) => socket.sent.filter((frame) => frame === CLIENT_PING);

describe("RpcSessionFactory", () => {
  it.effect("asks for frame parts and is ready once the first config snapshot is whole", () =>
    Effect.gen(function* () {
      const { factory, sockets } = yield* makeFactory();
      const session = yield* factory.connect(PREPARED);
      const ready = yield* Effect.forkChild(session.ready);
      const socket = yield* Queue.take(sockets);
      expect(socket.url).toBe(
        `${PREPARED.socketUrl}&protocolVersion=${STARTER_PROTOCOL_VERSION}&frameParts=1&ackWindow=${DEFAULT_SOCKET_ACK_WINDOW}`,
      );
      socket.open();

      const request = yield* awaitRequest(socket, 0);
      expect(request).toMatchObject({ tag: WS_METHODS.subscribeServerConfig, payload: {} });
      const parts = splitSocketFrame(configSnapshotFrame(request.id), 64);
      expect(parts.length).toBeGreaterThan(1);
      for (const part of parts.slice(0, -1)) socket.serverMessage(part);
      yield* TestClock.adjust(0);
      expect(ready.pollUnsafe()).toBeUndefined();

      socket.serverMessage(parts.at(-1) ?? "");
      yield* Fiber.join(ready);
      expect(yield* session.initialConfig).toEqual(SERVER_CONFIG);
    }),
  );

  it.effect("sends the client's protocol version on the socket URL", () =>
    Effect.gen(function* () {
      const { socket } = yield* connectReady();

      expect(new URL(socket.url).searchParams.get("protocolVersion")).toBe(
        String(STARTER_PROTOCOL_VERSION),
      );
    }),
  );

  it.effect.each([
    {
      established: false,
      closedWith: { _tag: "ConnectionBlockedError", reason: "unsupported" },
    },
    {
      established: true,
      closedWith: { _tag: "ConnectionTransientError", reason: "remote-unavailable" },
    },
  ])(
    "ends the session when config fails to decode, after readiness=$established",
    ({ established, closedWith }) =>
      Effect.gen(function* () {
        const { factory, sockets } = yield* makeFactory();
        const session = yield* factory.connect(PREPARED);
        const ready = yield* session.ready.pipe(Effect.exit, Effect.forkChild);
        const socket = yield* Queue.take(sockets);
        socket.open();
        const request = yield* awaitRequest(socket, 0);
        const unreadable = { ...encodeServerConfig(SERVER_CONFIG), version: 42 };
        if (established) {
          socket.serverMessage(configSnapshotFrame(request.id));
          yield* Fiber.join(ready);
          socket.serverMessage(configSnapshotFrame(request.id, unreadable));
        } else {
          socket.serverMessage(configSnapshotFrame(request.id, unreadable));
          expect(yield* Fiber.join(ready)).toMatchObject({
            _tag: "Failure",
            cause: { reasons: [{ _tag: "Fail", error: { reason: "unsupported" } }] },
          });
        }

        expect(yield* Effect.flip(session.closed)).toMatchObject(closedWith);
      }),
  );

  it.effect("fails readiness with the disconnect when the socket closes before its config", () =>
    Effect.gen(function* () {
      const { factory, sockets } = yield* makeFactory();
      const session = yield* factory.connect(PREPARED);
      const ready = yield* Effect.forkChild(Effect.flip(session.ready));
      const socket = yield* Queue.take(sockets);
      socket.open();
      yield* awaitRequest(socket, 0);
      socket.close(1012, "service restart");

      for (const error of [yield* Fiber.join(ready), yield* Effect.flip(session.closed)]) {
        expect(error).toMatchObject({
          _tag: "ConnectionTransientError",
          reason: "transport",
          detail: "Test environment disconnected.",
        });
      }
    }),
  );

  it.effect("pings only after 5 seconds without an inbound frame", () =>
    Effect.gen(function* () {
      const { session, socket } = yield* connectReady();
      const closed = yield* Effect.forkChild(Effect.flip(session.closed));

      // 20 seconds of traffic, longer than the ping timeout, sends no ping.
      for (let tick = 0; tick < 5; tick++) {
        yield* TestClock.adjust("4 seconds");
        socket.serverMessage(SERVER_PONG);
        yield* TestClock.adjust(0);
      }
      expect(sentPings(socket)).toHaveLength(0);
      expect(closed.pollUnsafe()).toBeUndefined();

      yield* TestClock.adjust("5 seconds");
      expect(sentPings(socket)).toHaveLength(1);
    }),
  );

  it.effect("drops the socket 15 seconds after the last frame once a ping went unanswered", () =>
    Effect.gen(function* () {
      const { session, socket } = yield* connectReady();
      const closed = yield* Effect.forkChild(Effect.flip(session.closed));

      yield* TestClock.adjust("5 seconds");
      expect(sentPings(socket)).toHaveLength(1);
      yield* TestClock.adjust("9999 millis");
      expect(closed.pollUnsafe()).toBeUndefined();

      yield* TestClock.adjust("1 millis");
      expect(yield* Fiber.join(closed)).toMatchObject({
        _tag: "ConnectionTransientError",
        reason: "transport",
        detail:
          "Test environment stopped responding for 15s. It may be overloaded, asleep, or off the network.",
      });
    }),
  );

  it.effect("pings instead of timing out when a throttled timer wakes late", () =>
    Effect.gen(function* () {
      const baseClock = yield* Clock.Clock;
      let extraSleepMs = 0;
      const throttledClock: Clock.Clock = {
        ...baseClock,
        sleep: (duration) => {
          const extra = extraSleepMs;
          extraSleepMs = 0;
          return baseClock.sleep(
            extra > 0 ? Duration.millis(Duration.toMillis(duration) + extra) : duration,
          );
        },
      };
      const { session, socket } = yield* connectReady({ pingInterval: "10 seconds" }).pipe(
        Effect.provideService(Clock.Clock, throttledClock),
      );
      const closed = yield* Effect.forkChild(Effect.flip(session.closed));

      // A frame at 7 seconds pushes the ping back; the next timer then wakes 16 seconds late.
      yield* TestClock.adjust("7 seconds");
      socket.serverMessage(SERVER_PONG);
      yield* TestClock.adjust(0);
      extraSleepMs = 16_000;
      yield* TestClock.adjust("3 seconds");
      expect(sentPings(socket)).toHaveLength(0);

      // The timer wakes 26 seconds after the last frame. No ping had gone out,
      // so it pings instead of dropping the socket.
      yield* TestClock.adjust("23 seconds");
      expect(sentPings(socket)).toHaveLength(1);
      expect(closed.pollUnsafe()).toBeUndefined();
    }),
  );

  it.effect.each([
    { name: "zero", pingInterval: 0 },
    { name: "infinite", pingInterval: Duration.infinity },
  ])("never pings or times out with a $name ping interval", ({ pingInterval }) =>
    Effect.gen(function* () {
      const { session, socket } = yield* connectReady({ pingInterval });
      const closed = yield* Effect.forkChild(Effect.flip(session.closed));

      yield* TestClock.adjust("1 minute");

      expect(sentPings(socket)).toHaveLength(0);
      expect(closed.pollUnsafe()).toBeUndefined();
    }),
  );

  it.effect("acknowledges a stream's chunks once per window", () =>
    Effect.gen(function* () {
      const { session, socket } = yield* connectReady();
      const received = yield* Queue.unbounded<NotesStreamEvent>();
      yield* session.client[WS_METHODS.notesSubscribe]({}).pipe(
        Stream.runForEach((event) => Queue.offer(received, event)),
        Effect.forkChild,
      );
      const request = yield* awaitRequest(socket, 1);
      expect(request.tag).toBe(WS_METHODS.notesSubscribe);
      const acks = () =>
        socket.sent
          .map((message) => decodeJson(message))
          .filter(
            (message) => isRpcAck(message) && String(message.requestId) === String(request.id),
          );

      const ackCounts: Array<number> = [];
      for (let revision = 1; revision <= 2 * DEFAULT_SOCKET_ACK_WINDOW; revision++) {
        socket.serverMessage(
          encodeJson({
            _tag: "Chunk",
            requestId: request.id,
            values: [{ type: "snapshot", revision, notes: [] }],
          }),
        );
        expect((yield* Queue.take(received)).revision).toBe(revision);
        yield* TestClock.adjust(0);
        ackCounts.push(acks().length);
      }

      expect(ackCounts).toEqual([0, 0, 0, 1, 1, 1, 1, 2]);
    }),
  );

  it.effect("counts every inbound frame, including ones that answer no request", () =>
    Effect.gen(function* () {
      const { session, socket } = yield* connectReady();
      const before = yield* session.inboundFrames;

      socket.serverMessage(SERVER_PONG);

      expect(yield* session.inboundFrames).toBe(before + 1);
    }),
  );

  it.effect("awaits a reply from a request until the next inbound frame", () =>
    Effect.gen(function* () {
      const { session, socket } = yield* connectReady();
      expect(yield* session.awaitingReply).toBe(false);

      yield* Effect.forkChild(session.probe);
      yield* awaitRequest(socket, 1);
      expect(yield* session.awaitingReply).toBe(true);

      socket.serverMessage(SERVER_PONG);
      expect(yield* session.awaitingReply).toBe(false);
    }),
  );

  it.effect("ends a stream at once when its socket closes", () =>
    Effect.gen(function* () {
      const { session, socket } = yield* connectReady();
      // Like the supervisor: the closed session interrupts its streams, and a
      // stream interrupt must not wait for a socket that is gone.
      const ended = yield* Effect.forkChild(
        Effect.raceFirst(
          Effect.flip(session.closed),
          session.client[WS_METHODS.notesSubscribe]({}).pipe(
            Stream.runDrain,
            Effect.andThen(Effect.never),
          ),
        ),
      );
      yield* awaitRequest(socket, 1);
      socket.close(1006);
      yield* TestClock.adjust("999 millis");

      expect(ended.pollUnsafe()).toBeDefined();
      // A request made after the close still fails instead of waiting forever.
      const lateProbe = yield* Effect.forkChild(session.probe);
      yield* TestClock.adjust("999 millis");
      expect(lateProbe.pollUnsafe()?._tag).toBe("Failure");
    }),
  );

  it.effect("closes the session when the server interrupts the config stream", () =>
    Effect.gen(function* () {
      const { session, socket } = yield* connectReady();

      const closedFiber = yield* Effect.forkChild(Effect.flip(session.closed));
      const request = yield* awaitRequest(socket, 0);
      socket.serverMessage(
        encodeJson({
          _tag: "Exit",
          requestId: request.id,
          exit: { _tag: "Failure", cause: [{ _tag: "Interrupt", fiberId: null }] },
        }),
      );

      expect(yield* Fiber.join(closedFiber)).toMatchObject({
        reason: "remote-unavailable",
        detail: "Test environment config subscription ended.",
      });
    }),
  );

  it.effect("rejects a server config for a different environment", () =>
    Effect.gen(function* () {
      const { factory, sockets } = yield* makeFactory();
      const session = yield* factory.connect(PREPARED);
      const readyFiber = yield* Effect.forkChild(Effect.flip(session.ready));
      const socket = yield* Queue.take(sockets);
      socket.open();
      const request = yield* awaitRequest(socket, 0);
      const encoded = encodeServerConfig(SERVER_CONFIG);
      socket.serverMessage(
        configSnapshotFrame(request.id, {
          ...encoded,
          environment: { ...encoded.environment, environmentId: "environment-2" },
        }),
      );

      const error = yield* Fiber.join(readyFiber);
      expect(error).toMatchObject({
        reason: "configuration",
        message: "Expected environment environment-1, but the server is environment environment-2.",
      });
    }),
  );
});
