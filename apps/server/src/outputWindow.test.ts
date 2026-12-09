import { assert, describe, it } from "@effect/vitest";
import { WS_METHODS } from "@starter/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { Rpc, RpcGroup, RpcMessage, RpcSerialization, RpcServer } from "effect/rpc";

import { withOutputWindow } from "./outputWindow.ts";

// A stream the server does not count-window.
const UNWINDOWED_STREAM = "test.subscribeUnwindowed";

describe("output window", () => {
  const setupOutputWindow = (tag: string, ackWindow: number) =>
    Effect.gen(function* () {
      const group = RpcGroup.make(Rpc.make(tag, { success: Schema.String, stream: true }));
      const output = yield* Queue.unbounded<string>();
      const responses = yield* Queue.unbounded<RpcMessage.FromServerEncoded>();
      const receive = yield* Deferred.make<Parameters<RpcServer.Protocol["Service"]["run"]>[0]>();
      const protocol = yield* RpcServer.Protocol.make((write) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(receive, write);
          const serialization = yield* RpcSerialization.RpcSerialization;
          return {
            disconnects: yield* Queue.unbounded<number>(),
            send: (_clientId, response) => Queue.offer(responses, response),
            end: () => Effect.void,
            clientIds: Effect.succeed(new Set([0])),
            initialMessage: Effect.succeedNone,
            supportsAck: true,
            supportsTransferables: false,
            supportsSpanPropagation: false,
            supportsNotifications: true,
            codecFor: serialization.codecFor,
          };
        }),
      );
      yield* RpcServer.make(group).pipe(
        Effect.provide(group.toLayerHandler(tag, () => Stream.fromQueue(output))),
        Effect.provideService(
          RpcServer.Protocol,
          ackWindow === 1 ? withOutputWindow(protocol) : withOutputWindow(protocol, { ackWindow }),
        ),
        Effect.forkScoped,
      );
      const write = yield* Deferred.await(receive);
      yield* write(0, { _tag: "Request", id: "1", tag, payload: null, headers: [] });
      return { output, responses, write };
    });

  it.effect.each([
    {
      tag: WS_METHODS.notesSubscribe,
      size: 64 * 1024,
      limit: 8,
      ackWindow: 1,
      releasedPerAck: 1,
    },
    {
      tag: UNWINDOWED_STREAM,
      size: 1,
      limit: 1,
      ackWindow: 1,
      releasedPerAck: 1,
    },
    {
      tag: WS_METHODS.notesSubscribe,
      size: 1,
      limit: 8,
      ackWindow: 4,
      releasedPerAck: 4,
    },
    {
      tag: UNWINDOWED_STREAM,
      size: 1,
      limit: 8,
      ackWindow: 4,
      releasedPerAck: 4,
    },
  ] as const)(
    "limits $tag ($size-byte chunks, ackWindow=$ackWindow) to $limit pending and releases $releasedPerAck per Ack",
    ({ tag, size, limit, ackWindow, releasedPerAck }) =>
      Effect.gen(function* () {
        const { output, responses, write } = yield* setupOutputWindow(tag, ackWindow);

        for (let index = 0; index < limit; index++) {
          const value = String(index).repeat(size);
          yield* Queue.offer(output, value);
          yield* TestClock.adjust(0);
          assert.equal(yield* Queue.size(responses), 1);
          assert.deepEqual(yield* Queue.take(responses), {
            _tag: "Chunk",
            requestId: "1",
            values: [value],
          });
        }

        const cycles = releasedPerAck > 1 ? 2 : 1;
        let nextSeq = limit;
        for (let cycle = 0; cycle < cycles; cycle++) {
          const blockedValue = String(nextSeq++ % 10).repeat(size);
          yield* Queue.offer(output, blockedValue);
          yield* TestClock.adjust(0);
          assert.equal(yield* Queue.size(responses), 0);

          yield* write(0, { _tag: "Ack", requestId: "1" });
          const resumed = yield* Queue.take(responses);
          assert.equal(resumed._tag, "Chunk");
          if (resumed._tag === "Chunk") assert.deepEqual(resumed.values, [blockedValue]);

          for (let index = 1; index < releasedPerAck; index++) {
            const value = String(nextSeq++ % 10).repeat(size);
            yield* Queue.offer(output, value);
            yield* TestClock.adjust(0);
            assert.equal(yield* Queue.size(responses), 1);
            assert.deepEqual(yield* Queue.take(responses), {
              _tag: "Chunk",
              requestId: "1",
              values: [value],
            });
          }
        }

        yield* Queue.offer(output, "j");
        yield* TestClock.adjust(0);
        assert.equal(yield* Queue.size(responses), 0);
        yield* write(0, { _tag: "Interrupt", requestId: "1" });
        assert.equal((yield* Queue.take(responses))._tag, "Exit");
      }).pipe(Effect.provide(RpcSerialization.layerJson)),
  );
});
