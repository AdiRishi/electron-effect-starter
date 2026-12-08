import {
  type CreateNoteInput,
  type DeleteNoteInput,
  type Note,
  NoteId,
  NoteNotFoundError,
  type UpdateNoteInput,
} from "@starter/contracts";
import { createAgent } from "@ui-sdk/react/agent";
import { useState, useSyncExternalStore } from "react";
import { describe, expect, it } from "vitest";
import { userEvent } from "vitest/browser";

import { render, type Screen } from "../../test/render.tsx";
import { NotesWorkspace } from "./NotesWorkspace.tsx";

/** The notes server, in process: commands change its list and every subscriber sees the change. */
class FakeNotesServer {
  private listeners = new Set<() => void>();
  private clock = 0;
  notes: ReadonlyArray<Note>;

  constructor(notes: ReadonlyArray<Note>) {
    this.notes = notes;
    this.clock = notes.length;
  }

  private stamp() {
    this.clock += 1;
    return `2026-03-01T09:${String(this.clock).padStart(2, "0")}:00.000Z`;
  }

  private publish(notes: ReadonlyArray<Note>) {
    this.notes = notes;
    for (const listener of this.listeners) listener();
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  snapshot = () => this.notes;

  create = async (input: CreateNoteInput): Promise<Note> => {
    const stamp = this.stamp();
    const note: Note = {
      id: NoteId.make(`note-${this.clock}`),
      title: input.title,
      body: input.body ?? "",
      pinned: input.pinned ?? false,
      createdAt: stamp,
      updatedAt: stamp,
    };
    this.publish([...this.notes, note]);
    return note;
  };

  update = async ({ id, ...changes }: UpdateNoteInput): Promise<Note> => {
    const current = this.notes.find((note) => note.id === id);
    if (current === undefined) throw new NoteNotFoundError({ id });
    const updated: Note = { ...current, ...changes, updatedAt: this.stamp() };
    this.publish(this.notes.map((note) => (note.id === id ? updated : note)));
    return updated;
  };

  delete = async ({ id }: DeleteNoteInput): Promise<void> => {
    if (!this.notes.some((note) => note.id === id)) throw new NoteNotFoundError({ id });
    this.publish(this.notes.filter((note) => note.id !== id));
  };

  titled(title: string): Note | undefined {
    return this.notes.find((note) => note.title === title);
  }
}

function Workspace(props: { readonly server: FakeNotesServer }) {
  const notes = useSyncExternalStore(props.server.subscribe, props.server.snapshot);
  const [selectedNoteId, setSelectedNoteId] = useState<NoteId | null>(null);
  return (
    <NotesWorkspace
      notes={notes}
      selectedNoteId={selectedNoteId}
      onSelectNote={setSelectedNoteId}
      onCreateNote={props.server.create}
      onUpdateNote={props.server.update}
      onDeleteNote={props.server.delete}
    />
  );
}

const note = (
  id: string,
  title: string,
  updatedMinute: number,
  fields: Partial<Note> = {},
): Note => ({
  id: NoteId.make(id),
  title,
  body: "",
  pinned: false,
  createdAt: "2026-02-01T08:00:00.000Z",
  updatedAt: `2026-02-01T08:${String(updatedMinute).padStart(2, "0")}:00.000Z`,
  ...fields,
});

const seededServer = () =>
  new FakeNotesServer([
    note("groceries", "Groceries", 10, { body: "Oat milk and lemons" }),
    note("trip", "Lisbon trip", 30, { body: "Book the tram tour" }),
    note("ideas", "Side project ideas", 20),
  ]);

const listedTitles = (screen: Screen) =>
  screen
    .getByRole("listbox", { name: "All notes" })
    .getByRole("option")
    .elements()
    .map((option) => option.textContent);

let approveConfirmedSteps = false;
const agent = createAgent({ allow: (step) => !step.confirm || approveConfirmedSteps });

describe("NotesWorkspace", () => {
  it("lists pinned notes first, then the most recently updated", async () => {
    const server = new FakeNotesServer([
      note("old", "Old note", 1),
      note("new", "New idea", 50),
      note("pinned", "Pinned plan", 5, { pinned: true }),
    ]);
    await using screen = await render(<Workspace server={server} />);

    expect(listedTitles(screen)).toEqual(["Pinned plan, pinned", "New idea", "Old note"]);
  });

  it("creates a note and opens it in the editor", async () => {
    const server = seededServer();
    await using screen = await render(<Workspace server={server} />);

    await screen.getByRole("button", { name: "New note" }).click();

    await expect.element(screen.getByLabelText("Note title")).toHaveValue("Untitled");
    expect(server.notes).toHaveLength(4);
    await expect
      .element(screen.getByRole("option", { name: "Untitled" }))
      .toHaveAttribute("aria-selected", "true");
  });

  it("saves an edited title and body to the server", async () => {
    const server = seededServer();
    await using screen = await render(<Workspace server={server} />);

    await screen.getByRole("option", { name: "Groceries" }).click();
    const save = screen.getByRole("button", { name: "Save note" });
    await expect.element(save).toHaveAttribute("aria-disabled", "true");

    await screen.getByLabelText("Note title").fill("Weekly groceries");
    await screen.getByLabelText("Note body").fill("Oat milk, lemons and rice");
    await expect.element(screen.getByText("Unsaved changes")).toBeVisible();
    await save.click();

    await expect.element(screen.getByRole("option", { name: "Weekly groceries" })).toBeVisible();
    expect(server.titled("Weekly groceries")?.body).toBe("Oat milk, lemons and rice");
    await expect.element(save).toHaveAttribute("aria-disabled", "true");
  });

  it("refuses to save a blank title", async () => {
    const server = seededServer();
    await using screen = await render(<Workspace server={server} />);

    await screen.getByRole("option", { name: "Groceries" }).click();
    await screen.getByLabelText("Note title").fill("   ");
    await screen.getByRole("button", { name: "Save note" }).click();

    await expect.element(screen.getByText("Give the note a title.")).toBeVisible();
    expect(server.titled("Groceries")).toBeDefined();
  });

  it("pins a note with the keyboard and moves it to the top once saved", async () => {
    const server = seededServer();
    await using screen = await render(<Workspace server={server} />);

    await screen.getByRole("option", { name: "Groceries" }).click();
    const pin = screen.getByRole("switch", { name: "Pin to top" });
    await expect.element(pin).not.toBeChecked();
    pin.element().focus();
    await userEvent.keyboard(" ");
    await expect.element(pin).toBeChecked();
    expect(listedTitles(screen)[0]).toBe("Lisbon trip");

    await screen.getByRole("button", { name: "Save note" }).click();

    await expect.poll(() => listedTitles(screen)[0]).toBe("Groceries, pinned");
    expect(server.titled("Groceries")?.pinned).toBe(true);

    await screen.getByRole("option", { name: "Lisbon trip" }).click();
    await screen.getByLabelText("Note body").fill("Book the tram tour on Friday");
    await screen.getByRole("button", { name: "Save note" }).click();
    await expect.element(screen.getByText("Unsaved changes")).not.toBeInTheDocument();
    expect(listedTitles(screen)).toEqual([
      "Groceries, pinned",
      "Lisbon trip",
      "Side project ideas",
    ]);
  });

  it("filters the list by title or body text", async () => {
    await using screen = await render(<Workspace server={seededServer()} />);
    const search = screen.getByLabelText("Search notes");

    await search.fill("tram");
    await expect.poll(() => listedTitles(screen)).toEqual(["Lisbon trip"]);

    await search.fill("GROCER");
    await expect.poll(() => listedTitles(screen)).toEqual(["Groceries"]);

    await search.fill("nothing like this");
    await expect.element(screen.getByText('No notes match "nothing like this".')).toBeVisible();
  });

  it("deletes a note only after confirmation", async () => {
    const server = seededServer();
    await using screen = await render(<Workspace server={server} />);

    await screen.getByRole("option", { name: "Lisbon trip" }).click();
    await screen.getByRole("button", { name: "Delete note" }).click();
    const dialog = screen.getByRole("alertdialog", { name: 'Delete "Lisbon trip"?' });
    await expect.element(dialog).toBeVisible();

    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Delete note" })).toHaveFocus();
    expect(server.titled("Lisbon trip")).toBeDefined();

    await screen.getByRole("button", { name: "Delete note" }).click();
    await screen.getByRole("button", { name: "Delete forever" }).click();

    await expect
      .element(screen.getByRole("option", { name: "Lisbon trip" }))
      .not.toBeInTheDocument();
    expect(server.titled("Lisbon trip")).toBeUndefined();
    await expect.element(screen.getByText("Select a note, or create a new one.")).toBeVisible();
  });

  it("lets an agent find every control, write a note, and delete only with approval", async () => {
    const server = seededServer();
    await using screen = await render(<Workspace server={server} />);
    await screen.getByRole("option", { name: "Groceries" }).click();
    await expect.element(screen.getByLabelText("Note title")).toHaveValue("Groceries");

    const components = agent
      .snapshot()
      .filter((entry) => !entry.offPage && entry.component !== "more");
    for (const entry of components) {
      expect(entry.label, `${entry.component} ${entry.ref} has no name`).toBeTruthy();
    }
    const labels = components.map((entry) => entry.label);
    for (const label of [
      "Search notes",
      "New note",
      "All notes",
      "Note title",
      "Note body",
      "Pin to top",
      "Save note",
      "Delete note",
    ]) {
      expect(labels, `${label} is missing from the snapshot`).toContain(label);
    }

    const created = await agent.act({ steps: [{ ref: "New note", action: "press" }] });
    expect(created.ok, created.error?.message).toBe(true);
    await expect.element(screen.getByLabelText("Note title")).toHaveValue("Untitled");

    const edited = await agent.act({
      steps: [
        { ref: "Note title", action: "setValue", args: ["Agent checklist"] },
        { ref: "Note body", action: "setValue", args: ["Written through the agent bridge"] },
        { ref: "Save note", action: "press" },
      ],
    });
    expect(edited.ok, edited.error?.message).toBe(true);
    await expect.element(screen.getByRole("option", { name: "Agent checklist" })).toBeVisible();
    expect(server.titled("Agent checklist")?.body).toBe("Written through the agent bridge");

    const remove = { steps: [{ ref: "Delete note", action: "press", args: ["Delete forever"] }] };
    approveConfirmedSteps = false;
    expect((await agent.act(remove)).ok).toBe(false);
    expect(server.titled("Agent checklist")).toBeDefined();

    approveConfirmedSteps = true;
    const removed = await agent.act(remove);
    expect(removed.ok, removed.error?.message).toBe(true);
    await expect
      .element(screen.getByRole("option", { name: "Agent checklist" }))
      .not.toBeInTheDocument();
    expect(server.titled("Agent checklist")).toBeUndefined();
  });
});
