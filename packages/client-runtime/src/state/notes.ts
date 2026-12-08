import { type Note, type NotesStreamEvent, WS_METHODS } from "@starter/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Atom from "effect/reactivity/Atom";

import { EnvironmentRpcClient } from "../rpc/client.ts";
import { type ClientRuntimeContext, createRpcCommand } from "./runtime.ts";

export interface NotesState {
  readonly revision: number;
  readonly notes: ReadonlyArray<Note>;
}

/**
 * A snapshot replaces everything, including the revision, because a restarted
 * server counts again from zero. A change at or below the current revision was
 * already applied.
 */
export function applyNotesStreamEvent(
  current: NotesState | undefined,
  event: NotesStreamEvent,
): NotesState | undefined {
  if (event.type === "snapshot") return { revision: event.revision, notes: event.notes };
  if (current === undefined || event.revision <= current.revision) return current;
  switch (event.type) {
    case "upserted": {
      const index = current.notes.findIndex((note) => note.id === event.note.id);
      return {
        revision: event.revision,
        notes:
          index === -1
            ? [...current.notes, event.note]
            : current.notes.map((note, position) => (position === index ? event.note : note)),
      };
    }
    case "deleted":
      return {
        revision: event.revision,
        notes: current.notes.filter((note) => note.id !== event.id),
      };
  }
}

export function createNotesAtoms<E>(context: ClientRuntimeContext<E>) {
  const notesAtom = context.runtime
    .atom(
      Stream.unwrap(
        EnvironmentRpcClient.pipe(
          Effect.map((rpc) => rpc.subscribe(WS_METHODS.notesSubscribe, {})),
        ),
      ).pipe(
        Stream.mapAccum(
          (): NotesState | undefined => undefined,
          (current, event) => {
            const next = applyNotesStreamEvent(current, event);
            return [next, next === undefined || next === current ? [] : [next.notes]] as const;
          },
        ),
      ),
    )
    .pipe(Atom.withLabel("client-runtime:notes"));

  return {
    notesAtom,
    createNote: createRpcCommand(context, WS_METHODS.notesCreate),
    updateNote: createRpcCommand(context, WS_METHODS.notesUpdate),
    deleteNote: createRpcCommand(context, WS_METHODS.notesDelete),
  };
}
