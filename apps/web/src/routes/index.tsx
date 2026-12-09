import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { NoteId } from "@starter/contracts";
import { createFileRoute } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { requireClient } from "../auth/guards.ts";
import { NotesWorkspace } from "../components/NotesWorkspace.tsx";

const decodeNoteId = Schema.decodeUnknownOption(NoteId);

export const Route = createFileRoute("/")({
  // A malformed `note`, such as a blank one from a hand-edited URL, selects nothing.
  validateSearch: (search): { readonly note?: NoteId } =>
    Option.match(decodeNoteId(search.note), { onNone: () => ({}), onSome: (note) => ({ note }) }),
  beforeLoad: ({ context }) => requireClient(context.session),
  component: NotesRoute,
});

function NotesRoute() {
  const { client } = Route.useRouteContext();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const notesResult = useAtomValue(client.notes.notesAtom);
  const createNote = useAtomSet(client.notes.createNote, { mode: "promise" });
  const updateNote = useAtomSet(client.notes.updateNote, { mode: "promise" });
  const deleteNote = useAtomSet(client.notes.deleteNote, { mode: "promise" });

  return (
    <NotesWorkspace
      notes={AsyncResult.isSuccess(notesResult) ? notesResult.value : null}
      selectedNoteId={search.note ?? null}
      onSelectNote={(id) => navigate({ search: id === null ? {} : { note: id }, replace: true })}
      onCreateNote={createNote}
      onUpdateNote={updateNote}
      onDeleteNote={deleteNote}
    />
  );
}
