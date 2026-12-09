import type {
  CreateNoteInput,
  DeleteNoteInput,
  Note,
  NoteId,
  UpdateNoteInput,
} from "@starter/contracts";
import { useBlocker } from "@tanstack/react-router";
import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  type AlertDialogController,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
  createAlertDialogController,
} from "@ui-sdk/react/alert-dialog";
import { Button } from "@ui-sdk/react/button";
import { Field, FieldError, FieldLabel } from "@ui-sdk/react/field";
import { Input } from "@ui-sdk/react/input";
import { Listbox, ListboxItem } from "@ui-sdk/react/listbox";
import { Switch, SwitchThumb } from "@ui-sdk/react/switch";
import { Textarea } from "@ui-sdk/react/textarea";
import { toast } from "@ui-sdk/react/toast";
import { PinIcon } from "lucide-react";
import { type FormEvent, type RefObject, useEffect, useRef, useState } from "react";

import { errorMessage } from "../errorMessage.ts";
import { NEW_NOTE_INPUT } from "../notes/newNote.ts";
import { ConfirmActionDialog } from "./ConfirmActionDialog.tsx";

const updatedAtFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

export interface NotesWorkspaceProps {
  /** Null until the first snapshot arrives. A write's result is in it once the write resolves. */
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
  const { notes, selectedNoteId, onSelectNote } = props;
  const [query, setQuery] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  const [deleteDialog] = useState(() => createAlertDialogController<Note>());
  const deleting = useRef(new Set<NoteId>());
  const shownNote = useRef<Note | null>(null);
  const noteOptions = useRef(new Map<NoteId, HTMLElement>());
  const newNoteButton = useRef<HTMLButtonElement>(null);
  // Read before the delete, since the note leaves the list before the delete resolves.
  const neighbourOfDeleted = useRef<NoteId | null>(null);

  const visibleNotes =
    notes === null ? [] : notes.filter((note) => matchesQuery(note, query)).toSorted(compareNotes);
  const selectedNote = notes?.find((note) => note.id === selectedNoteId) ?? null;

  // oxlint-disable-next-line starter/no-unreasoned-state-sync -- moves the router off a note another window deleted, and tells the person.
  useEffect(() => {
    if (selectedNote !== null) {
      shownNote.current = selectedNote;
      return;
    }
    if (notes === null || selectedNoteId === null || deleting.current.has(selectedNoteId)) return;
    const shown = shownNote.current;
    onSelectNote(null);
    toast.info(
      shown?.id === selectedNoteId ? `"${shown.title}" was deleted.` : "That note was deleted.",
    );
  }, [notes, selectedNote, selectedNoteId, onSelectNote]);

  const createNote = async () => {
    const created = await props.onCreateNote(NEW_NOTE_INPUT).then(
      (note) => ({ note, error: null }),
      (error: unknown) => ({ note: null, error: errorMessage(error) }),
    );
    setCreateError(created.error);
    if (created.note !== null) {
      setQuery("");
      onSelectNote(created.note.id);
    }
  };

  const deleteNote = async (note: Note) => {
    const index = visibleNotes.findIndex((candidate) => candidate.id === note.id);
    neighbourOfDeleted.current = (visibleNotes[index + 1] ?? visibleNotes[index - 1])?.id ?? null;
    deleting.current.add(note.id);
    await props.onDeleteNote({ id: note.id }).catch((cause: unknown) => {
      deleting.current.delete(note.id);
      throw cause;
    });
    onSelectNote(null);
  };

  const focusAfterDelete = () => {
    const neighbour = neighbourOfDeleted.current;
    return (
      (neighbour === null ? undefined : noteOptions.current.get(neighbour)) ?? newNoteButton.current
    );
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
        <Button ref={newNoteButton} data-variant="solid" onClick={createNote}>
          New note
        </Button>
        {createError !== null && (
          <p role="alert" className="m-0 text-destructive">
            {createError}
          </p>
        )}
        {notes === null ? (
          <p role="status" className="m-0 text-muted-foreground">
            Loading notes...
          </p>
        ) : visibleNotes.length === 0 ? (
          <p className="m-0 text-muted-foreground">
            {notes.length === 0 ? "No notes yet." : `No notes match "${query.trim()}".`}
          </p>
        ) : (
          <Listbox
            aria-label="All notes"
            activation="manual"
            className="min-h-0 w-full flex-1 overflow-y-auto"
            value={selectedNoteId}
            onValueChange={onSelectNote}
          >
            {visibleNotes.map((note) => (
              <ListboxItem
                key={note.id}
                ref={(element) => {
                  if (element === null) return;
                  noteOptions.current.set(note.id, element);
                  return () => {
                    noteOptions.current.delete(note.id);
                  };
                }}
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
            deleteDialog={deleteDialog}
            deletingRef={deleting}
            onUpdateNote={props.onUpdateNote}
          />
        )}
      </section>
      <ConfirmActionDialog
        controller={deleteDialog}
        subject={selectedNote}
        title={(note) => `Delete "${note.title}"?`}
        description="The note disappears from every connected window. You can't undo this."
        confirmLabel="Delete forever"
        agentConfirm={() => "Deletes this note permanently."}
        pendingAnnouncement="Deleting note"
        onConfirm={deleteNote}
        focusAfterConfirm={focusAfterDelete}
      />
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

/** Keeps only the fields the person changed again while the save was in flight. */
function draftAfterSave(current: NoteDraft, submitted: NoteDraft): NoteDraft {
  const { title, body, pinned } = current;
  return {
    ...(title !== undefined && title !== submitted.title ? { title } : {}),
    ...(body !== undefined && body !== submitted.body ? { body } : {}),
    ...(pinned !== undefined && pinned !== submitted.pinned ? { pinned } : {}),
  };
}

function NoteEditor(props: {
  readonly note: Note;
  readonly deleteDialog: AlertDialogController<Note>;
  /** A confirmed delete discards the draft, so leaving the deleted note asks nothing. */
  readonly deletingRef: RefObject<ReadonlySet<NoteId>>;
  readonly onUpdateNote: (input: UpdateNoteInput) => Promise<Note>;
}) {
  const { note, deletingRef } = props;
  const [draft, setDraft] = useState<NoteDraft>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const changes = draftChanges(note, draft);
  const unsaved = Object.keys(changes).length > 0;

  const leave = useBlocker({
    shouldBlockFn: () => !deletingRef.current.has(note.id),
    disabled: !unsaved,
    // Electron cancels a window close without asking when unload is blocked.
    enableBeforeUnload: window.desktopBridge === undefined,
    withResolver: true,
  });

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!unsaved) return;
    const submitted = draft;
    setSaving(true);
    const error = await props.onUpdateNote({ id: note.id, ...changes }).then(
      () => null,
      (cause: unknown) => errorMessage(cause),
    );
    setSaving(false);
    setSaveError(error);
    if (error === null) setDraft((current) => draftAfterSave(current, submitted));
  };

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-5">
      <div className="flex items-center justify-between gap-4">
        <p className="m-0 text-muted-foreground">
          Updated {updatedAtFormat.format(new Date(note.updatedAt))}
        </p>
        <AlertDialogTrigger
          controller={props.deleteDialog}
          payload={note}
          data-variant="destructive"
        >
          Delete note
        </AlertDialogTrigger>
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
            disabled={!unsaved || saving}
            focusableWhenDisabled
          >
            Save note
          </Button>
          <span role="status" className="text-muted-foreground">
            {saving ? "Saving..." : unsaved ? "Unsaved changes" : ""}
          </span>
        </div>
        {saveError !== null && (
          <p role="alert" className="m-0 text-destructive">
            {saveError}
          </p>
        )}
      </form>
      <AlertDialog
        open={leave.status === "blocked"}
        onOpenChange={(open, details) => {
          if (open || leave.status !== "blocked") return;
          if (details.returnValue === "discard") leave.proceed();
          else leave.reset();
        }}
      >
        <AlertDialogBackdrop />
        <AlertDialogContent className="flex max-w-md flex-col gap-4">
          <div className="flex flex-col gap-1">
            <AlertDialogTitle className="m-0 text-base font-semibold">
              Discard unsaved changes?
            </AlertDialogTitle>
            <AlertDialogDescription className="m-0 text-muted-foreground">
              Your edits to "{note.title}" are lost if you leave without saving.
            </AlertDialogDescription>
          </div>
          <div className="flex justify-end gap-2">
            <AlertDialogClose>Keep editing</AlertDialogClose>
            <AlertDialogClose value="discard" data-variant="destructive">
              Discard changes
            </AlertDialogClose>
          </div>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
