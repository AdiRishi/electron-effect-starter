import {
  NoteId,
  NoteNotFoundError,
  type CreateNoteInput,
  type Note,
  type NotesStreamEvent,
  type UpdateNoteInput,
} from "@starter/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type { PersistenceError } from "../persistence/Errors.ts";
import * as Notes from "../persistence/Notes.ts";
import { rpcInitialItems } from "../rpcInitialItems.ts";

export interface NotesServiceShape {
  readonly list: Effect.Effect<ReadonlyArray<Note>, PersistenceError>;
  readonly create: (input: CreateNoteInput) => Effect.Effect<Note, PersistenceError>;
  readonly update: (
    input: UpdateNoteInput,
  ) => Effect.Effect<Note, NoteNotFoundError | PersistenceError>;
  readonly delete: (id: NoteId) => Effect.Effect<void, NoteNotFoundError | PersistenceError>;
  /** A snapshot, then every change after it. Revisions increase by one per change. */
  readonly subscribe: Stream.Stream<NotesStreamEvent, PersistenceError>;
}

export class NotesService extends Context.Service<NotesService, NotesServiceShape>()(
  "@starter/server/notes/NotesService",
) {}

type NotesChange = Exclude<NotesStreamEvent, { readonly type: "snapshot" }>;

const make = Effect.gen(function* () {
  const repository = yield* Notes.NotesRepository;
  const random = yield* SecureRandom.SecureRandom;
  const changes = yield* PubSub.unbounded<NotesChange>();
  const revision = yield* Ref.make(0);
  // Writes and their change events go out in one order, so a subscriber never sees an older
  // revision of a note after a newer one.
  const writeLock = yield* Semaphore.make(1);

  const publish = (change: (revision: number) => NotesChange) =>
    Ref.updateAndGet(revision, (current) => current + 1).pipe(
      Effect.flatMap((next) => PubSub.publish(changes, change(next))),
    );

  const create = Effect.fn("NotesService.create")(function* (input: CreateNoteInput) {
    const id = NoteId.make(yield* random.uuidV4().pipe(Effect.orDie));
    const now = DateTime.formatIso(yield* DateTime.now);
    const note: Note = {
      id,
      title: input.title,
      body: input.body ?? "",
      pinned: input.pinned ?? false,
      createdAt: now,
      updatedAt: now,
    };
    yield* repository.upsert(note);
    yield* publish((next) => ({ type: "upserted", revision: next, note }));
    return note;
  }, writeLock.withPermits(1));

  const update = Effect.fn("NotesService.update")(function* (input: UpdateNoteInput) {
    const existing = yield* repository.getById(input.id);
    if (Option.isNone(existing)) return yield* new NoteNotFoundError({ id: input.id });
    const note: Note = {
      ...existing.value,
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.body === undefined ? {} : { body: input.body }),
      ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
      updatedAt: DateTime.formatIso(yield* DateTime.now),
    };
    yield* repository.upsert(note);
    yield* publish((next) => ({ type: "upserted", revision: next, note }));
    return note;
  }, writeLock.withPermits(1));

  const deleteNote = Effect.fn("NotesService.delete")(function* (id: NoteId) {
    if (!(yield* repository.delete(id))) return yield* new NoteNotFoundError({ id });
    yield* publish((next) => ({ type: "deleted", revision: next, id }));
  }, writeLock.withPermits(1));

  const subscribe = Stream.unwrap(
    Effect.gen(function* () {
      // Subscribe and read under the write lock: no write lands between the snapshot and the feed.
      const { subscription, notes, snapshotRevision } = yield* writeLock.withPermits(1)(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          return {
            subscription,
            notes: yield* repository.list,
            snapshotRevision: yield* Ref.get(revision),
          };
        }),
      );
      return rpcInitialItems<NotesStreamEvent>([
        { type: "snapshot", revision: snapshotRevision, notes },
      ]).pipe(Stream.concat(Stream.fromSubscription(subscription)));
    }),
  );

  return NotesService.of({
    list: repository.list,
    create,
    update,
    delete: deleteNote,
    subscribe,
  });
});

export const layer = Layer.effect(NotesService, make);
