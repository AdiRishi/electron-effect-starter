import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { NoteId, type NotesStreamEvent } from "@starter/contracts";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as DatabaseMigrationProgress from "../persistence/DatabaseMigrationProgress.ts";
import * as NotesRepository from "../persistence/Notes.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as NotesService from "./NotesService.ts";

const layerWith = <E, R>(repository: Layer.Layer<NotesRepository.NotesRepository, E, R>) =>
  NotesService.layer.pipe(
    Layer.provide(repository),
    Layer.provide(Sqlite.layerMemory),
    Layer.provide(DatabaseMigrationProgress.layer),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const layer = layerWith(NotesRepository.layer);

const summarize = (event: NotesStreamEvent) =>
  event.type === "snapshot"
    ? { type: event.type, revision: event.revision, titles: event.notes.map((note) => note.title) }
    : event.type === "upserted"
      ? { type: event.type, revision: event.revision, title: event.note.title }
      : { type: event.type, revision: event.revision };

it.effect("lists pinned notes first, then the most recently updated", () =>
  Effect.gen(function* () {
    const notes = yield* NotesService.NotesService;
    const first = yield* notes.create({ title: "First" });
    yield* TestClock.adjust("1 second");
    yield* notes.create({ title: "Second" });
    yield* TestClock.adjust("1 second");
    yield* notes.create({ title: "Pinned", pinned: true });
    yield* TestClock.adjust("1 second");
    const { note: edited } = yield* notes.update({ id: first.note.id, body: "edited" });

    const listed = yield* notes.list;

    assert.deepStrictEqual(
      listed.map((note) => note.title),
      ["Pinned", "First", "Second"],
    );
    assert.deepStrictEqual(
      { title: edited.title, body: edited.body, pinned: edited.pinned },
      { title: "First", body: "edited", pinned: false },
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("updating or deleting a missing note fails with NoteNotFoundError", () =>
  Effect.gen(function* () {
    const notes = yield* NotesService.NotesService;
    const id = NoteId.make("missing");

    const updateError = yield* Effect.flip(notes.update({ id, title: "Nope" }));
    const deleteError = yield* Effect.flip(notes.delete(id));

    assert.strictEqual(updateError._tag, "NoteNotFoundError");
    assert.strictEqual(deleteError._tag, "NoteNotFoundError");
  }).pipe(Effect.provide(layer)),
);

it.effect("a subscriber gets a snapshot, then each write's change event in revision order", () =>
  Effect.gen(function* () {
    const notes = yield* NotesService.NotesService;
    yield* notes.create({ title: "Existing" });
    const snapshotSeen = yield* Deferred.make<void>();
    const events = yield* notes.subscribe.pipe(
      Stream.tap((event) =>
        event.type === "snapshot" ? Deferred.succeed(snapshotSeen, undefined) : Effect.void,
      ),
      Stream.take(4),
      Stream.runCollect,
      Effect.forkScoped,
    );
    yield* Deferred.await(snapshotSeen);

    const created = yield* notes.create({ title: "Live" });
    const renamed = yield* notes.update({ id: created.note.id, title: "Renamed" });
    const deleted = yield* notes.delete(created.note.id);

    const [snapshot, ...changes] = yield* Fiber.join(events);
    assert.deepStrictEqual(snapshot === undefined ? undefined : summarize(snapshot), {
      type: "snapshot",
      revision: 1,
      titles: ["Existing"],
    });
    assert.deepStrictEqual(changes.map(summarize), [
      { type: "upserted", revision: 2, title: "Live" },
      { type: "upserted", revision: 3, title: "Renamed" },
      { type: "deleted", revision: 4 },
    ]);
    assert.deepStrictEqual(changes, [created, renamed, deleted]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("a write interrupted after its commit still reaches subscribers", () =>
  Effect.gen(function* () {
    const committed = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const pausingRepository = Layer.effect(
      NotesRepository.NotesRepository,
      Effect.gen(function* () {
        const repository = yield* NotesRepository.NotesRepository;
        return NotesRepository.NotesRepository.of({
          ...repository,
          upsert: (note) =>
            repository
              .upsert(note)
              .pipe(
                Effect.andThen(
                  note.title === "Interrupted"
                    ? Deferred.succeed(committed, undefined).pipe(
                        Effect.andThen(Deferred.await(release)),
                      )
                    : Effect.void,
                ),
              ),
        });
      }),
    ).pipe(Layer.provide(NotesRepository.layer));

    yield* Effect.gen(function* () {
      const notes = yield* NotesService.NotesService;
      const snapshotSeen = yield* Deferred.make<void>();
      const events = yield* notes.subscribe.pipe(
        Stream.tap((event) =>
          event.type === "snapshot" ? Deferred.succeed(snapshotSeen, undefined) : Effect.void,
        ),
        Stream.takeUntil((event) => event.type === "upserted" && event.note.title === "After"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* Deferred.await(snapshotSeen);

      const write = yield* notes.create({ title: "Interrupted" }).pipe(Effect.forkScoped);
      yield* Deferred.await(committed);
      const interrupted = yield* Fiber.interrupt(write).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(interrupted);
      yield* notes.create({ title: "After" });

      assert.deepStrictEqual((yield* Fiber.join(events)).map(summarize), [
        { type: "snapshot", revision: 0, titles: [] },
        { type: "upserted", revision: 1, title: "Interrupted" },
        { type: "upserted", revision: 2, title: "After" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerWith(pausingRepository)));
  }),
);
