import type {
  CreateNoteInput,
  DeleteNoteInput,
  Note,
  NoteId,
  UpdateNoteInput,
} from "@starter/contracts";
import { Button } from "@ui-sdk/react/button";
import { Field, FieldError, FieldLabel } from "@ui-sdk/react/field";
import { Input } from "@ui-sdk/react/input";
import { Listbox, ListboxItem } from "@ui-sdk/react/listbox";
import { Switch, SwitchThumb } from "@ui-sdk/react/switch";
import { Textarea } from "@ui-sdk/react/textarea";
import { PinIcon } from "lucide-react";
import { type FormEvent, useState } from "react";

import { errorMessage } from "../errorMessage.ts";
import { ConfirmActionDialog } from "./ConfirmActionDialog.tsx";

export const NEW_NOTE_INPUT: CreateNoteInput = { title: "Untitled" };

const updatedAtFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

export interface NotesWorkspaceProps {
  /** Null until the first snapshot arrives. */
  readonly notes: ReadonlyArray<Note> | null;
  readonly selectedNoteId: NoteId | null;
  readonly onSelectNote: (id: NoteId | null) => void;
  readonly onCreateNote: (input: CreateNoteInput) => Promise<Note>;
  readonly onUpdateNote: (input: UpdateNoteInput) => Promise<Note>;
  readonly onDeleteNote: (input: DeleteNoteInput) => Promise<void>;
}

function compareNotes(left: Note, right: Note): number {
  if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
  return right.updatedAt.localeCompare(left.updatedAt);
}

function matchesQuery(note: Note, query: string): boolean {
  const needle = query.trim().toLocaleLowerCase();
  return (
    needle === "" ||
    note.title.toLocaleLowerCase().includes(needle) ||
    note.body.toLocaleLowerCase().includes(needle)
  );
}

export function NotesWorkspace(props: NotesWorkspaceProps) {
  const [query, setQuery] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  const visibleNotes =
    props.notes === null
      ? []
      : props.notes.filter((note) => matchesQuery(note, query)).toSorted(compareNotes);
  const selectedNote = props.notes?.find((note) => note.id === props.selectedNoteId) ?? null;

  const createNote = async () => {
    const created = await props.onCreateNote(NEW_NOTE_INPUT).then(
      (note) => ({ note, error: null }),
      (error: unknown) => ({ note: null, error: errorMessage(error) }),
    );
    setCreateError(created.error);
    if (created.note !== null) {
      setQuery("");
      props.onSelectNote(created.note.id);
    }
  };

  const deleteNote = async (input: DeleteNoteInput) => {
    await props.onDeleteNote(input);
    props.onSelectNote(null);
  };

  return (
    <div className="grid h-full min-h-0 grid-cols-[18rem_minmax(0,1fr)]">
      <aside className="flex min-h-0 flex-col gap-3 border-r border-border p-4">
        <Field>
          <FieldLabel>Search notes</FieldLabel>
          <Input
            type="search"
            className="w-full"
            placeholder="Title or text"
            value={query}
            onValueChange={setQuery}
          />
        </Field>
        <Button data-variant="solid" onClick={createNote}>
          New note
        </Button>
        {createError !== null && (
          <p role="alert" className="m-0 text-destructive">
            {createError}
          </p>
        )}
        {props.notes === null ? (
          <p role="status" className="m-0 text-muted-foreground">
            Loading notes...
          </p>
        ) : visibleNotes.length === 0 ? (
          <p className="m-0 text-muted-foreground">
            {props.notes.length === 0 ? "No notes yet." : `No notes match "${query.trim()}".`}
          </p>
        ) : (
          <Listbox
            aria-label="All notes"
            activation="manual"
            className="min-h-0 w-full flex-1 overflow-y-auto"
            value={props.selectedNoteId}
            onValueChange={props.onSelectNote}
          >
            {visibleNotes.map((note) => (
              <ListboxItem
                key={note.id}
                value={note.id}
                className="data-selected:bg-muted data-selected:font-semibold"
              >
                <span className="min-w-0 flex-1 truncate">{note.title}</span>
                {note.pinned && (
                  <>
                    <PinIcon aria-hidden="true" className="size-3.5 shrink-0" />
                    <span className="sr-only">, pinned</span>
                  </>
                )}
              </ListboxItem>
            ))}
          </Listbox>
        )}
      </aside>
      <section className="min-h-0 overflow-y-auto p-6">
        {selectedNote === null ? (
          <div className="grid h-full place-items-center text-muted-foreground">
            <p className="m-0">Select a note, or create a new one.</p>
          </div>
        ) : (
          <NoteEditor
            key={selectedNote.id}
            note={selectedNote}
            onUpdateNote={props.onUpdateNote}
            onDeleteNote={deleteNote}
          />
        )}
      </section>
    </div>
  );
}

/** Edits the server's note in place; a field shows the server's value until the person changes it. */
interface NoteDraft {
  readonly title?: string;
  readonly body?: string;
  readonly pinned?: boolean;
}

function draftChanges(note: Note, draft: NoteDraft): Omit<UpdateNoteInput, "id"> {
  const title = draft.title?.trim();
  return {
    ...(title !== undefined && title !== note.title ? { title } : {}),
    ...(draft.body !== undefined && draft.body !== note.body ? { body: draft.body } : {}),
    ...(draft.pinned !== undefined && draft.pinned !== note.pinned ? { pinned: draft.pinned } : {}),
  };
}

function NoteEditor(props: {
  readonly note: Note;
  readonly onUpdateNote: (input: UpdateNoteInput) => Promise<Note>;
  readonly onDeleteNote: (input: DeleteNoteInput) => Promise<void>;
}) {
  const { note } = props;
  const [draft, setDraft] = useState<NoteDraft>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const changes = draftChanges(note, draft);
  const dirty = Object.keys(changes).length > 0;

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!dirty) return;
    setSaving(true);
    const error = await props.onUpdateNote({ id: note.id, ...changes }).then(
      () => null,
      (cause: unknown) => errorMessage(cause),
    );
    setSaving(false);
    setSaveError(error);
    if (error === null) setDraft({});
  };

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-5">
      <div className="flex items-center justify-between gap-4">
        <p className="m-0 text-muted-foreground">
          Updated {updatedAtFormat.format(new Date(note.updatedAt))}
        </p>
        <ConfirmActionDialog
          triggerLabel="Delete note"
          title={`Delete "${note.title}"?`}
          description="The note disappears from every connected window. You can't undo this."
          confirmLabel="Delete forever"
          agentConfirm="Deletes this note permanently."
          pendingAnnouncement="Deleting note"
          onConfirm={() => props.onDeleteNote({ id: note.id })}
        />
      </div>
      <form className="flex flex-col gap-5" onSubmit={save}>
        <Field>
          <FieldLabel>Note title</FieldLabel>
          <Input
            required
            pattern=".*\S.*"
            className="w-full"
            value={draft.title ?? note.title}
            onValueChange={(title) => setDraft((current) => ({ ...current, title }))}
          />
          <FieldError>Give the note a title.</FieldError>
        </Field>
        <Field>
          <FieldLabel>Note body</FieldLabel>
          <Textarea
            className="min-h-64 w-full"
            value={draft.body ?? note.body}
            onValueChange={(body) => setDraft((current) => ({ ...current, body }))}
          />
        </Field>
        <Field className="flex-row items-center gap-2">
          <Switch
            checked={draft.pinned ?? note.pinned}
            onCheckedChange={(pinned) => setDraft((current) => ({ ...current, pinned }))}
          >
            <SwitchThumb />
          </Switch>
          <FieldLabel>Pin to top</FieldLabel>
        </Field>
        <div className="flex items-center gap-3">
          <Button
            type="submit"
            data-variant="solid"
            disabled={!dirty || saving}
            focusableWhenDisabled
          >
            Save note
          </Button>
          <span role="status" className="text-muted-foreground">
            {saving ? "Saving..." : dirty ? "Unsaved changes" : ""}
          </span>
        </div>
        {saveError !== null && (
          <p role="alert" className="m-0 text-destructive">
            {saveError}
          </p>
        )}
      </form>
    </div>
  );
}
