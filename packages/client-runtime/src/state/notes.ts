import {
  type Note,
  type NotesStreamDeletedEvent,
  type NotesStreamEvent,
  type NotesStreamSnapshotEvent,
  type NotesStreamUpsertedEvent,
  WS_METHODS,
} from "@starter/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { EnvironmentRpcClient } from "../rpc/client.ts";
import { type ClientRuntimeContext, createRpcCommand } from "./runtime.ts";

export interface NotesState {
  readonly revision: number;
  readonly notes: ReadonlyArray<Note>;
}

/** A write's change, as the server numbered it and broadcast it on the notes stream. */
export type NotesChange = NotesStreamUpsertedEvent | NotesStreamDeletedEvent;

function applyNotesChange(notes: ReadonlyArray<Note>, change: NotesChange): ReadonlyArray<Note> {
  if (change.type === "deleted") return notes.filter((note) => note.id !== change.id);
  const index = notes.findIndex((note) => note.id === change.note.id);
  return index === -1
    ? [...notes, change.note]
    : notes.map((note, position) => (position === index ? change.note : note));
}

/**
 * A snapshot replaces everything, including the revision, because a restarted
 * server counts again from zero. A change at or below the current revision was
 * already applied.
 */
export function applyNotesStreamEvent(
  current: NotesState | undefined,
  event: NotesStreamEvent,
): NotesState | undefined {
  if (event.type === "snapshot") return { revision: event.revision, notes: event.notes };
  if (current === undefined || event.revision <= current.revision) return current;
  return { revision: event.revision, notes: applyNotesChange(current.notes, event) };
}

/** The stream's state and the snapshot it counts from. */
export interface NotesFeed {
  readonly snapshot: NotesStreamSnapshotEvent;
  readonly state: NotesState;
}

export function followNotesStream(
  current: NotesFeed | undefined,
  event: NotesStreamEvent,
): NotesFeed | undefined {
  const state = applyNotesStreamEvent(current?.state, event);
  if (state === undefined) return undefined;
  if (event.type === "snapshot") return { snapshot: event, state };
  return current === undefined || state === current.state ? current : { ...current, state };
}

/**
 * This client's write replies the stream has not delivered yet, in revision order. Their
 * revisions count from `snapshot`, so a later snapshot makes them meaningless.
 */
export interface NotesReplies {
  readonly snapshot: NotesStreamSnapshotEvent | null;
  readonly changes: ReadonlyArray<NotesChange>;
}

export const NO_NOTES_REPLIES: NotesReplies = { snapshot: null, changes: [] };

/**
 * Drops the replies the stream has reached. A new snapshot drops them all: it holds
 * every committed write, and a restarted server numbers its changes again from zero.
 */
export function settleNotesReplies(
  replies: NotesReplies,
  feed: NotesFeed | undefined,
): NotesReplies {
  if (feed === undefined || replies.snapshot !== feed.snapshot) return NO_NOTES_REPLIES;
  const changes = replies.changes.filter((change) => change.revision > feed.state.revision);
  return changes.length === replies.changes.length ? replies : { ...replies, changes };
}

/** A reply the stream already delivered, or one before the first snapshot, adds nothing. */
export function recordNotesReply(
  replies: NotesReplies,
  feed: NotesFeed | undefined,
  reply: NotesChange,
): NotesReplies {
  const settled = settleNotesReplies(replies, feed);
  if (feed === undefined || reply.revision <= feed.state.revision) return settled;
  return {
    snapshot: feed.snapshot,
    changes: [...settled.changes, reply].toSorted((left, right) => left.revision - right.revision),
  };
}

/** The stream's notes with this client's pending replies on top. */
export function notesWithReplies(feed: NotesFeed, replies: NotesReplies): ReadonlyArray<Note> {
  return settleNotesReplies(replies, feed).changes.reduce(applyNotesChange, feed.state.notes);
}

export function createNotesAtoms<E>(context: ClientRuntimeContext<E>) {
  const feedAtom = context.runtime
    .atom(
      Stream.unwrap(
        EnvironmentRpcClient.pipe(
          Effect.map((rpc) => rpc.subscribe(WS_METHODS.notesSubscribe, {})),
        ),
      ).pipe(
        Stream.mapAccum(
          (): NotesFeed | undefined => undefined,
          (current, event) => {
            const next = followNotesStream(current, event);
            return [next, next === undefined || next === current ? [] : [next]] as const;
          },
        ),
      ),
    )
    .pipe(Atom.withLabel("client-runtime:notes-feed"));

  const currentFeed = (result: AsyncResult.AsyncResult<NotesFeed, unknown>) =>
    Option.getOrUndefined(AsyncResult.value(result));

  // Recomputes with each stream update, so the replies it reached drop out.
  const repliesAtom: Atom.Writable<NotesReplies, NotesChange> = Atom.writable(
    (get): NotesReplies =>
      settleNotesReplies(
        Option.getOrElse(get.self<NotesReplies>(), () => NO_NOTES_REPLIES),
        currentFeed(get(feedAtom)),
      ),
    (ctx, reply: NotesChange) =>
      ctx.setSelf(recordNotesReply(ctx.get(repliesAtom), currentFeed(ctx.get(feedAtom)), reply)),
  ).pipe(Atom.withLabel("client-runtime:notes-replies"));

  /** The stream's notes, with each write this client made shown as soon as its command resolves. */
  const notesAtom = Atom.make((get) =>
    AsyncResult.map(get(feedAtom), (feed) => notesWithReplies(feed, get(repliesAtom))),
  ).pipe(Atom.withLabel("client-runtime:notes"));

  const recordReply = <Change extends NotesChange>(change: Change, get: Atom.FnContext) => {
    get.set(repliesAtom, change);
    return change;
  };

  return {
    notesAtom,
    createNote: createRpcCommand(
      context,
      WS_METHODS.notesCreate,
      (change, get) => recordReply(change, get).note,
    ),
    updateNote: createRpcCommand(
      context,
      WS_METHODS.notesUpdate,
      (change, get) => recordReply(change, get).note,
    ),
    deleteNote: createRpcCommand(context, WS_METHODS.notesDelete, (change, get) => {
      recordReply(change, get);
    }),
  };
}
