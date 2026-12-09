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
import { makeTestRpcClient, SERVER_CONFIG, TARGET } from "../testing/fixtures.ts";
import {
  createNotesAtoms,
  followNotesStream,
  NO_NOTES_REPLIES,
  type NotesChange,
  type NotesFeed,
  type NotesReplies,
  notesWithReplies,
  recordNotesReply,
  settleNotesReplies,
} from "./notes.ts";
import { makeClientRuntimeContext } from "./runtime.ts";

const note = (id: string, title: string): Note => ({
  id: NoteId.make(id),
  title,
  body: "",
  pinned: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
});

/**
 * A session whose notes stream replays whatever the test offers to `events`. A create
 * answers with the change in `createReply`, which the test publishes on its own schedule.
 */
const makeNotesSession = Effect.fn("TestNotesSession.make")(function* (
  createReply: NotesChange & { readonly type: "upserted" } = {
    type: "upserted",
    revision: 1,
    note: note("created", "Created"),
  },
) {
  const events = yield* Queue.unbounded<NotesStreamEvent>();
  const client = yield* makeTestRpcClient({
    "notes.subscribe": () => Stream.fromQueue(events),
    "notes.create": () => Effect.succeed(createReply),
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
  return { session, events };
});

const makeNotesHarness = Effect.fn("TestNotesHarness.make")(function* (
  createReply?: NotesChange & { readonly type: "upserted" },
) {
  const first = yield* makeNotesSession(createReply);
  const session = yield* SubscriptionRef.make(Option.some(first.session));
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session,
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const context = makeClientRuntimeContext(
    EnvironmentRpc.layer.pipe(
      Layer.provideMerge(Layer.succeed(EnvironmentSupervisor.EnvironmentSupervisor, supervisor)),
    ),
  );
  const { notesAtom, createNote } = createNotesAtoms(context);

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
    create: Effect.gen(function* () {
      yield* AtomRegistry.mount(registry, createNote);
      registry.set(createNote, { title: "Created" });
      return yield* AtomRegistry.getResult(registry, createNote, { suspendOnWaiting: true });
    }),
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

  it.effect("lists a created note when the create resolves, before its stream event", () =>
    Effect.gen(function* () {
      const created = note("b", "Created");
      const harness = yield* makeNotesHarness({ type: "upserted", revision: 2, note: created });
      yield* Queue.offer(harness.events, {
        type: "snapshot",
        revision: 1,
        notes: [note("a", "Groceries")],
      });
      yield* harness.nextNotes;

      expect(yield* harness.create).toEqual(created);
      expect(yield* harness.nextNotes).toEqual([note("a", "Groceries"), created]);

      yield* Queue.offer(harness.events, { type: "upserted", revision: 2, note: created });
      yield* Queue.offer(harness.events, { type: "upserted", revision: 3, note: note("c", "C") });
      expect(yield* harness.nextNotes).toEqual([note("a", "Groceries"), created, note("c", "C")]);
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

describe("notes replies", () => {
  const snapshot = (revision: number, notes: ReadonlyArray<Note>) =>
    followNotesStream(undefined, { type: "snapshot", revision, notes });
  const upserted = (revision: number, upsertedNote: Note): NotesChange => ({
    type: "upserted",
    revision,
    note: upsertedNote,
  });
  const deleted = (revision: number, id: string): NotesChange => ({
    type: "deleted",
    revision,
    id: NoteId.make(id),
  });
  const titles = (feed: NotesFeed | undefined, replies: NotesReplies) =>
    feed === undefined ? undefined : notesWithReplies(feed, replies).map((shown) => shown.title);

  it("shows a reply at once and only once when its stream event lands", () => {
    let feed = snapshot(1, [note("a", "Groceries")]);
    const reply = upserted(2, note("b", "Ideas"));

    const replies = recordNotesReply(NO_NOTES_REPLIES, feed, reply);
    expect(titles(feed, replies)).toEqual(["Groceries", "Ideas"]);

    feed = followNotesStream(feed, reply);
    expect(titles(feed, replies)).toEqual(["Groceries", "Ideas"]);
    expect(settleNotesReplies(replies, feed).changes).toEqual([]);
  });

  it("ignores a reply whose stream event already landed", () => {
    let feed = snapshot(1, [note("a", "Groceries")]);
    feed = followNotesStream(feed, upserted(2, note("a", "Groceries draft")));
    feed = followNotesStream(feed, upserted(3, note("a", "Groceries from the laptop")));

    const replies = recordNotesReply(
      NO_NOTES_REPLIES,
      feed,
      upserted(2, note("a", "Groceries draft")),
    );

    expect(replies.changes).toEqual([]);
    expect(titles(feed, replies)).toEqual(["Groceries from the laptop"]);
  });

  it("applies another client's earlier change while a reply waits, and skips no later one", () => {
    let feed = snapshot(1, [note("a", "Groceries")]);
    const replies = recordNotesReply(NO_NOTES_REPLIES, feed, upserted(3, note("a", "Food")));

    feed = followNotesStream(feed, upserted(2, note("b", "From the laptop")));
    expect(titles(feed, replies)).toEqual(["Food", "From the laptop"]);

    feed = followNotesStream(feed, upserted(3, note("a", "Food")));
    feed = followNotesStream(feed, upserted(4, note("c", "Also from the laptop")));
    expect(titles(feed, replies)).toEqual(["Food", "From the laptop", "Also from the laptop"]);
  });

  it("keeps a deleted note hidden when an older edit of it arrives first", () => {
    let feed = snapshot(1, [note("a", "Groceries"), note("b", "Ideas")]);
    const replies = recordNotesReply(NO_NOTES_REPLIES, feed, deleted(3, "a"));
    expect(titles(feed, replies)).toEqual(["Ideas"]);

    feed = followNotesStream(feed, upserted(2, note("a", "Groceries edited elsewhere")));
    expect(titles(feed, replies)).toEqual(["Ideas"]);

    feed = followNotesStream(feed, deleted(3, "a"));
    expect(titles(feed, replies)).toEqual(["Ideas"]);
  });

  it("drops every pending reply when a new snapshot arrives", () => {
    const feed = snapshot(7, [note("a", "Groceries")]);
    const replies = recordNotesReply(NO_NOTES_REPLIES, feed, upserted(9, note("b", "Ideas")));

    // A restarted server counts from zero, so revision 9 would otherwise stay pending.
    const restarted = followNotesStream(feed, {
      type: "snapshot",
      revision: 1,
      notes: [note("a", "Groceries")],
    });

    expect(titles(restarted, replies)).toEqual(["Groceries"]);
  });
});
