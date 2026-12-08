import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { NoteId } from "@starter/contracts";
import { createFileRoute } from "@tanstack/react-router";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { requireClient } from "../auth/guards.ts";
import { NotesWorkspace } from "../components/NotesWorkspace.tsx";
import { errorMessage } from "../errorMessage.ts";

const NotesSearch = Schema.Struct({ note: Schema.optionalKey(NoteId) });

export const Route = createFileRoute("/")({
  validateSearch: Schema.toStandardSchemaV1(NotesSearch),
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

  if (AsyncResult.isFailure(notesResult)) {
    return (
      <p role="alert" className="m-0 p-6 text-destructive">
        Notes could not load. {errorMessage(Cause.squash(notesResult.cause))}
      </p>
    );
  }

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
