import {
  type CreateNoteInput,
  type DeleteNoteInput,
  type Note,
  NoteId,
  NoteNotFoundError,
  type UpdateNoteInput,
} from "@starter/contracts";
import {
  followNotesStream,
  NO_NOTES_REPLIES,
  type NotesChange,
  type NotesFeed,
  notesWithReplies,
  recordNotesReply,
} from "@starter/client-runtime/state/notes";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { createAgent } from "@ui-sdk/react/agent";
import { toast } from "@ui-sdk/react/toast";
import { useSyncExternalStore } from "react";
import { describe, expect, it, onTestFinished } from "vitest";
import { page, userEvent } from "vitest/browser";

import { render, type Screen } from "../../test/render.tsx";
import { NotesWorkspace } from "./NotesWorkspace.tsx";

/**
 * The notes server and this window's notes state, reconciled by the real client-runtime
 * functions. The stream delivers each change before the write replies, unless `holdStream()`
 * keeps it back until `deliverStream()`.
 */
class FakeNotesServer {
  private listeners = new Set<() => void>();
  private clock = 0;
  private revision = 0;
  private holding = false;
  private held: Array<NotesChange> = [];
  private feed: NotesFeed | undefined;
  private replies = NO_NOTES_REPLIES;
  private shown: ReadonlyArray<Note>;
  /** What the server has stored. */
  notes: ReadonlyArray<Note>;
  /** Set to make every update and delete fail with it. */
  failure: Error | null = null;

  constructor(notes: ReadonlyArray<Note>) {
    this.notes = notes;
    this.clock = notes.length;
    this.feed = followNotesStream(undefined, { type: "snapshot", revision: 0, notes });
    this.shown = notes;
  }

  private stamp() {
    this.clock += 1;
    return `2026-03-01T09:${String(this.clock).padStart(2, "0")}:00.000Z`;
  }

  private show() {
    this.shown = this.feed === undefined ? [] : notesWithReplies(this.feed, this.replies);
    for (const listener of this.listeners) listener();
  }

  private commit<Change extends NotesChange>(change: (revision: number) => Change): Change {
    this.revision += 1;
    const event = change(this.revision);
    this.notes =
      event.type === "deleted"
        ? this.notes.filter((note) => note.id !== event.id)
        : [...this.notes.filter((note) => note.id !== event.note.id), event.note];
    this.held.push(event);
    if (!this.holding) this.deliverStream();
    return event;
  }

  private reply<Change extends NotesChange>(event: Change): Change {
    this.replies = recordNotesReply(this.replies, this.feed, event);
    this.show();
    return event;
  }

  holdStream() {
    this.holding = true;
  }

  deliverStream() {
    for (const event of this.held.splice(0)) this.feed = followNotesStream(this.feed, event);
    this.show();
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  snapshot = () => this.shown;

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
    return this.reply(this.commit((revision) => ({ type: "upserted", revision, note }) as const))
      .note;
  };

  update = async ({ id, ...changes }: UpdateNoteInput): Promise<Note> => {
    if (this.failure !== null) throw this.failure;
    const current = this.notes.find((note) => note.id === id);
    if (current === undefined) throw new NoteNotFoundError({ id });
    const note: Note = { ...current, ...changes, updatedAt: this.stamp() };
    return this.reply(this.commit((revision) => ({ type: "upserted", revision, note }) as const))
      .note;
  };

  delete = async ({ id }: DeleteNoteInput): Promise<void> => {
    if (this.failure !== null) throw this.failure;
    if (!this.notes.some((note) => note.id === id)) throw new NoteNotFoundError({ id });
    this.reply(this.commit((revision) => ({ type: "deleted", revision, id }) as const));
  };

  /** Another window's delete: it reaches this window only through the stream. */
  deleteElsewhere(id: NoteId) {
    this.commit((revision) => ({ type: "deleted", revision, id }) as const);
  }

  titled(title: string): Note | undefined {
    return this.notes.find((note) => note.title === title);
  }
}

/** The notes route's wiring: the open note lives in `?note=`. */
function Workspace(props: { readonly server: FakeNotesServer }) {
  const notes = useSyncExternalStore(props.server.subscribe, props.server.snapshot);
  const search = useSearch({ strict: false });
  const navigate = useNavigate();
  return (
    <NotesWorkspace
      notes={notes}
      selectedNoteId={search.note ?? null}
      onSelectNote={(id) =>
        navigate({ to: "/", search: id === null ? {} : { note: id }, replace: true })
      }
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

const openNoteId = (screen: Screen) => screen.router?.state.location.search.note;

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

  it("opens a created note when the reply arrives before the notes stream", async () => {
    const server = seededServer();
    server.holdStream();
    await using screen = await render(<Workspace server={server} />);

    await screen.getByRole("button", { name: "New note" }).click();

    await expect.element(screen.getByLabelText("Note title")).toHaveValue("Untitled");
    await expect
      .element(screen.getByRole("option", { name: "Untitled" }))
      .toHaveAttribute("aria-selected", "true");
    await expect
      .element(screen.getByText("Select a note, or create a new one."))
      .not.toBeInTheDocument();

    server.deliverStream();
    await expect.element(screen.getByLabelText("Note title")).toHaveValue("Untitled");
    expect(listedTitles(screen)).toHaveLength(4);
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

  it("keeps the saved text when the reply arrives before the notes stream", async () => {
    const server = seededServer();
    await using screen = await render(<Workspace server={server} />);
    await screen.getByRole("option", { name: "Groceries" }).click();
    server.holdStream();

    await screen.getByLabelText("Note title").fill("Weekly groceries");
    await screen.getByLabelText("Note body").fill("Oat milk, lemons and rice");
    await screen.getByRole("button", { name: "Save note" }).click();

    await expect
      .element(screen.getByRole("button", { name: "Save note" }))
      .toHaveAttribute("aria-disabled", "true");
    await expect.element(screen.getByText("Unsaved changes")).not.toBeInTheDocument();
    await expect.element(screen.getByLabelText("Note title")).toHaveValue("Weekly groceries");
    await expect
      .element(screen.getByLabelText("Note body"))
      .toHaveValue("Oat milk, lemons and rice");
    await expect.element(screen.getByRole("option", { name: "Weekly groceries" })).toBeVisible();

    server.deliverStream();
    await expect.element(screen.getByLabelText("Note title")).toHaveValue("Weekly groceries");
    await expect.element(screen.getByText("Unsaved changes")).not.toBeInTheDocument();
  });

  it("keeps the edits and shows why a save failed", async () => {
    const server = seededServer();
    server.failure = new Error("The server is not reachable.");
    await using screen = await render(<Workspace server={server} />);
    await screen.getByRole("option", { name: "Groceries" }).click();

    await screen.getByLabelText("Note body").fill("Oat milk, lemons and rice");
    await screen.getByRole("button", { name: "Save note" }).click();

    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("The server is not reachable.");
    await expect
      .element(screen.getByLabelText("Note body"))
      .toHaveValue("Oat milk, lemons and rice");
    await expect.element(screen.getByText("Unsaved changes")).toBeVisible();
    expect(server.titled("Groceries")?.body).toBe("Oat milk and lemons");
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

    await expect.element(screen.getByRole("option").first()).toHaveTextContent("Groceries, pinned");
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

  it("deletes a note only after confirmation and moves focus to the next note", async () => {
    const server = seededServer();
    await using screen = await render(<Workspace server={server} />);

    await screen.getByRole("option", { name: "Side project ideas" }).click();
    await screen.getByRole("button", { name: "Delete note" }).click();
    const dialog = page.getByRole("alertdialog", { name: 'Delete "Side project ideas"?' });
    await expect.element(dialog).toBeVisible();

    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Delete note" })).toHaveFocus();
    expect(server.titled("Side project ideas")).toBeDefined();

    await screen.getByRole("button", { name: "Delete note" }).click();
    await page.getByRole("button", { name: "Delete forever" }).click();

    await expect
      .element(screen.getByRole("option", { name: "Side project ideas" }))
      .not.toBeInTheDocument();
    expect(server.titled("Side project ideas")).toBeUndefined();
    await expect.element(screen.getByText("Select a note, or create a new one.")).toBeVisible();
    await expect.element(screen.getByRole("option", { name: "Groceries" })).toHaveFocus();
    expect(openNoteId(screen)).toBeUndefined();
  });

  it("moves focus to the new note button after deleting the last note", async () => {
    const server = new FakeNotesServer([note("only", "Only note", 1)]);
    await using screen = await render(<Workspace server={server} />);

    await screen.getByRole("option", { name: "Only note" }).click();
    await screen.getByRole("button", { name: "Delete note" }).click();
    await page.getByRole("button", { name: "Delete forever" }).click();

    await expect.element(screen.getByText("No notes yet.")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "New note" })).toHaveFocus();
  });

  it("keeps the delete dialog open and shows why the delete failed", async () => {
    const server = seededServer();
    server.failure = new Error("The server is not reachable.");
    await using screen = await render(<Workspace server={server} />);

    await screen.getByRole("option", { name: "Lisbon trip" }).click();
    await screen.getByRole("button", { name: "Delete note" }).click();
    await page.getByRole("button", { name: "Delete forever" }).click();

    const dialog = page.getByRole("alertdialog", { name: 'Delete "Lisbon trip"?' });
    await expect
      .element(dialog.getByRole("alert"))
      .toHaveTextContent("The server is not reachable.");
    await expect.element(dialog).toBeVisible();
    expect(server.titled("Lisbon trip")).toBeDefined();
  });

  it("asks before another note replaces unsaved edits", async () => {
    await using screen = await render(<Workspace server={seededServer()} />);
    await screen.getByRole("option", { name: "Groceries" }).click();
    await screen.getByLabelText("Note body").fill("Oat milk, lemons and rice");

    await screen.getByRole("option", { name: "Lisbon trip" }).click();
    const dialog = page.getByRole("alertdialog", { name: "Discard unsaved changes?" });
    await expect.element(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Keep editing" }).click();

    await expect.element(dialog).not.toBeInTheDocument();
    await expect
      .element(screen.getByLabelText("Note body"))
      .toHaveValue("Oat milk, lemons and rice");
    expect(openNoteId(screen)).toBe("groceries");

    await screen.getByRole("option", { name: "Lisbon trip" }).click();
    await dialog.getByRole("button", { name: "Discard changes" }).click();

    await expect.element(screen.getByLabelText("Note title")).toHaveValue("Lisbon trip");
    expect(openNoteId(screen)).toBe("trip");
  });

  it("closes a note another window deletes and says so", async () => {
    onTestFinished(() => toast.dismiss());
    const server = seededServer();
    await using screen = await render(<Workspace server={server} />, { router: "/?note=trip" });
    await expect.element(screen.getByLabelText("Note title")).toHaveValue("Lisbon trip");
    await screen.getByLabelText("Note body").fill("Book the tram tour on Friday");

    server.deleteElsewhere(NoteId.make("trip"));

    await expect.element(page.getByText('"Lisbon trip" was deleted.')).toBeVisible();
    await expect.element(screen.getByText("Select a note, or create a new one.")).toBeVisible();
    await expect.element(screen.getByLabelText("Note title")).not.toBeInTheDocument();
    expect(openNoteId(screen)).toBeUndefined();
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
