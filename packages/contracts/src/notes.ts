import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, NoteId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const Note = Schema.Struct({
  id: NoteId,
  title: TrimmedNonEmptyString,
  body: Schema.String,
  pinned: Schema.Boolean,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type Note = typeof Note.Type;

export const CreateNoteInput = Schema.Struct({
  title: TrimmedNonEmptyString,
  body: Schema.optionalKey(Schema.String),
  pinned: Schema.optionalKey(Schema.Boolean),
});
export type CreateNoteInput = typeof CreateNoteInput.Type;

export const UpdateNoteInput = Schema.Struct({
  id: NoteId,
  title: Schema.optionalKey(TrimmedNonEmptyString),
  body: Schema.optionalKey(Schema.String),
  pinned: Schema.optionalKey(Schema.Boolean),
});
export type UpdateNoteInput = typeof UpdateNoteInput.Type;

export const DeleteNoteInput = Schema.Struct({
  id: NoteId,
});
export type DeleteNoteInput = typeof DeleteNoteInput.Type;

export const NotesStreamSnapshotEvent = Schema.Struct({
  type: Schema.Literal("snapshot"),
  revision: NonNegativeInt,
  notes: Schema.Array(Note),
});
export type NotesStreamSnapshotEvent = typeof NotesStreamSnapshotEvent.Type;

export const NotesStreamUpsertedEvent = Schema.Struct({
  type: Schema.Literal("upserted"),
  revision: NonNegativeInt,
  note: Note,
});
export type NotesStreamUpsertedEvent = typeof NotesStreamUpsertedEvent.Type;

export const NotesStreamDeletedEvent = Schema.Struct({
  type: Schema.Literal("deleted"),
  revision: NonNegativeInt,
  id: NoteId,
});
export type NotesStreamDeletedEvent = typeof NotesStreamDeletedEvent.Type;

export const NotesStreamEvent = Schema.Union([
  NotesStreamSnapshotEvent,
  NotesStreamUpsertedEvent,
  NotesStreamDeletedEvent,
]);
export type NotesStreamEvent = typeof NotesStreamEvent.Type;

export class NoteNotFoundError extends Schema.TaggedError<
  NoteNotFoundError,
  { readonly brand: unique symbol }
>()("NoteNotFoundError", { id: NoteId }) {
  override get message(): string {
    return `Note ${this.id} does not exist.`;
  }
}
