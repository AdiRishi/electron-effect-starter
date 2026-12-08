import { type Note, NoteId, type NotesStreamEvent } from "@starter/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { AVAILABLE_CONNECTION_STATE } from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as EnvironmentRpc from "../rpc/client.ts";
import type * as RpcSession from "../rpc/session.ts";
import { makeTestRpcClient, preparedFor, SERVER_CONFIG, TARGET } from "../testing/fixtures.ts";
import { createNotesAtoms } from "./notes.ts";
import { makeClientRuntimeContext } from "./runtime.ts";

const note = (id: string, title: string): Note => ({
  id: NoteId.make(id),
  title,
  body: "",
  pinned: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
});

/** A session whose notes stream replays whatever the test offers to `events`. */
const makeNotesSession = Effect.fn("TestNotesSession.make")(function* () {
  const events = yield* Queue.unbounded<NotesStreamEvent>();
  const client = yield* makeTestRpcClient({ "notes.subscribe": () => Stream.fromQueue(events) });
  const session: RpcSession.RpcSession = {
    client,
    initialConfig: Effect.succeed(SERVER_CONFIG),
    subscribeServerConfig: () => Stream.never,
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
  return { session, events };
});

const makeNotesHarness = Effect.fn("TestNotesHarness.make")(function* () {
  const first = yield* makeNotesSession();
  const session = yield* SubscriptionRef.make(Option.some(first.session));
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session,
    prepared: yield* SubscriptionRef.make(Option.some(preparedFor(TARGET))),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const context = makeClientRuntimeContext(
    EnvironmentRpc.layer.pipe(
      Layer.provideMerge(Layer.succeed(EnvironmentSupervisor.EnvironmentSupervisor, supervisor)),
    ),
  );
  const { notesAtom } = createNotesAtoms(context);

  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  const results = yield* Queue.unbounded<ReadonlyArray<Note>>();
  registry.subscribe(
    notesAtom,
    (result) => {
      if (AsyncResult.isSuccess(result)) Queue.offerUnsafe(results, result.value);
    },
    { immediate: true },
  );

  return {
    events: first.events,
    nextNotes: Queue.take(results),
    reconnect: Effect.gen(function* () {
      const next = yield* makeNotesSession();
      yield* SubscriptionRef.set(session, Option.none());
      yield* SubscriptionRef.set(session, Option.some(next.session));
      return next.events;
    }),
  };
});

describe("notesAtom", () => {
  it.effect("applies upserts and deletes on top of the snapshot, skipping stale changes", () =>
    Effect.gen(function* () {
      const harness = yield* makeNotesHarness();

      yield* Queue.offer(harness.events, {
        type: "snapshot",
        revision: 1,
        notes: [note("a", "Groceries")],
      });
      expect(yield* harness.nextNotes).toEqual([note("a", "Groceries")]);

      yield* Queue.offer(harness.events, {
        type: "upserted",
        revision: 2,
        note: note("b", "Ideas"),
      });
      expect(yield* harness.nextNotes).toEqual([note("a", "Groceries"), note("b", "Ideas")]);

      yield* Queue.offer(harness.events, {
        type: "upserted",
        revision: 3,
        note: note("a", "Food"),
      });
      expect(yield* harness.nextNotes).toEqual([note("a", "Food"), note("b", "Ideas")]);

      yield* Queue.offer(harness.events, { type: "deleted", revision: 4, id: NoteId.make("b") });
      expect(yield* harness.nextNotes).toEqual([note("a", "Food")]);

      yield* Queue.offer(harness.events, { type: "upserted", revision: 4, note: note("c", "Old") });
      yield* Queue.offer(harness.events, { type: "upserted", revision: 5, note: note("d", "New") });
      expect(yield* harness.nextNotes).toEqual([note("a", "Food"), note("d", "New")]);
    }),
  );

  it.effect("resubscribes on the next session and takes its snapshot as the new state", () =>
    Effect.gen(function* () {
      const harness = yield* makeNotesHarness();
      yield* Queue.offer(harness.events, {
        type: "snapshot",
        revision: 7,
        notes: [note("a", "Groceries"), note("b", "Ideas")],
      });
      yield* harness.nextNotes;

      const events = yield* harness.reconnect;
      // A restarted server counts revisions from the start again.
      yield* Queue.offer(events, { type: "snapshot", revision: 1, notes: [note("b", "Ideas")] });
      expect(yield* harness.nextNotes).toEqual([note("b", "Ideas")]);

      yield* Queue.offer(events, { type: "upserted", revision: 2, note: note("c", "Plans") });
      expect(yield* harness.nextNotes).toEqual([note("b", "Ideas"), note("c", "Plans")]);
    }),
  );
});
