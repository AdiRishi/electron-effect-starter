import { describe, expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { NoteId } from "./baseSchemas.ts";
import { CreateNoteInput, NoteNotFoundError, NotesStreamEvent, UpdateNoteInput } from "./notes.ts";

const decodeCreate = Schema.decodeUnknownExit(CreateNoteInput);
const decodeUpdate = Schema.decodeUnknownSync(UpdateNoteInput);
const decodeStreamEvent = Schema.decodeUnknownExit(NotesStreamEvent);
const NoteNotFoundJson = Schema.toCodecJson(NoteNotFoundError);
const encodeNotFound = Schema.encodeSync(NoteNotFoundJson);
const decodeNotFound = Schema.decodeUnknownSync(NoteNotFoundJson);

describe("CreateNoteInput", () => {
  it("trims the title and rejects a blank one", () => {
    expect(decodeCreate({ title: "  Groceries " })).toEqual(Exit.succeed({ title: "Groceries" }));
    expect(Exit.isFailure(decodeCreate({ title: "   ", body: "milk" }))).toBe(true);
  });
});

describe("UpdateNoteInput", () => {
  it("leaves omitted fields absent so a partial update keeps the stored values", () => {
    const update = decodeUpdate({ id: "note-1", pinned: true });
    expect(update).toEqual({ id: "note-1", pinned: true });
    expect("title" in update).toBe(false);
    expect("body" in update).toBe(false);
  });
});

describe("NotesStreamEvent", () => {
  it("rejects an event type it does not know", () => {
    expect(Exit.isFailure(decodeStreamEvent({ type: "archived", revision: 1, id: "n" }))).toBe(
      true,
    );
  });
});

describe("NoteNotFoundError", () => {
  it("keeps its tag and id across the wire", () => {
    const error = new NoteNotFoundError({ id: NoteId.make("note-1") });
    const decoded = decodeNotFound(encodeNotFound(error));
    expect(decoded).toBeInstanceOf(NoteNotFoundError);
    expect(decoded._tag).toBe("NoteNotFoundError");
    expect(decoded.id).toBe("note-1");
  });
});
