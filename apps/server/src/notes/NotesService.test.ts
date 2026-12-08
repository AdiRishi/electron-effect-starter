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

const layer = NotesService.layer.pipe(
  Layer.provide(NotesRepository.layer),
  Layer.provide(Sqlite.layerMemory),
  Layer.provide(DatabaseMigrationProgress.layer),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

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
    const edited = yield* notes.update({ id: first.id, body: "edited" });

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

it.effect("a subscriber gets a snapshot, then each later change in revision order", () =>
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
    yield* notes.update({ id: created.id, title: "Renamed" });
    yield* notes.delete(created.id);

    assert.deepStrictEqual((yield* Fiber.join(events)).map(summarize), [
      { type: "snapshot", revision: 1, titles: ["Existing"] },
      { type: "upserted", revision: 2, title: "Live" },
      { type: "upserted", revision: 3, title: "Renamed" },
      { type: "deleted", revision: 4 },
    ]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
