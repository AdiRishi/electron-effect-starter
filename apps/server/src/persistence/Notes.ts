import { Note, NoteId } from "@starter/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { type PersistenceError, toPersistenceError } from "./Errors.ts";

const NoteRow = Schema.Struct({
  ...Note.fields,
  pinned: Schema.BooleanFromBit,
});

const NoteIdRequest = Schema.Struct({ id: NoteId });

export interface NotesRepositoryShape {
  /** Pinned notes first, then the most recently updated. */
  readonly list: Effect.Effect<ReadonlyArray<Note>, PersistenceError>;
  readonly getById: (id: NoteId) => Effect.Effect<Option.Option<Note>, PersistenceError>;
  readonly upsert: (note: Note) => Effect.Effect<void, PersistenceError>;
  /** False when no note had this id. */
  readonly delete: (id: NoteId) => Effect.Effect<boolean, PersistenceError>;
}

export class NotesRepository extends Context.Service<NotesRepository, NotesRepositoryShape>()(
  "@starter/server/persistence/Notes/NotesRepository",
) {}

const SELECT_COLUMNS = `
  id,
  title,
  body,
  pinned,
  created_at AS "createdAt",
  updated_at AS "updatedAt"
`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = sql.literal(SELECT_COLUMNS);

  const listAll = SqlSchema.findAll({
    Request: Schema.Void,
    Result: NoteRow,
    execute: () => sql`SELECT ${columns} FROM notes ORDER BY pinned DESC, updated_at DESC, id DESC`,
  });

  const findById = SqlSchema.findOneOption({
    Request: NoteIdRequest,
    Result: NoteRow,
    execute: ({ id }) => sql`SELECT ${columns} FROM notes WHERE id = ${id}`,
  });

  const upsert = SqlSchema.void({
    Request: NoteRow,
    execute: (note) => sql`
      INSERT INTO notes (id, title, body, pinned, created_at, updated_at)
      VALUES (${note.id}, ${note.title}, ${note.body}, ${note.pinned}, ${note.createdAt}, ${note.updatedAt})
      ON CONFLICT (id) DO UPDATE SET
        title = excluded.title,
        body = excluded.body,
        pinned = excluded.pinned,
        updated_at = excluded.updated_at
    `,
  });

  const deleteById = SqlSchema.findAll({
    Request: NoteIdRequest,
    Result: NoteIdRequest,
    execute: ({ id }) => sql`DELETE FROM notes WHERE id = ${id} RETURNING id`,
  });

  return NotesRepository.of({
    list: listAll(undefined).pipe(Effect.mapError(toPersistenceError("Notes.list"))),
    getById: Effect.fn("NotesRepository.getById")((id) =>
      findById({ id }).pipe(Effect.mapError(toPersistenceError("Notes.getById"))),
    ),
    upsert: Effect.fn("NotesRepository.upsert")((note) =>
      upsert(note).pipe(Effect.mapError(toPersistenceError("Notes.upsert"))),
    ),
    delete: Effect.fn("NotesRepository.delete")((id) =>
      deleteById({ id }).pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError(toPersistenceError("Notes.delete")),
      ),
    ),
  });
});

export const layer = Layer.effect(NotesRepository, make);
