import { RegistryContext } from "@effect/atom-react";
import { AVAILABLE_CONNECTION_STATE } from "@starter/client-runtime/connection";
import {
  type AuthAccessSnapshot,
  EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  type Note,
  NoteId,
} from "@starter/contracts";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, onTestFinished } from "vitest";
import { page } from "vitest/browser";

import { render, type Screen } from "../test/render.tsx";
import type { AppSession } from "./auth/gate.ts";
import { cookieAuth } from "./connection/backend.ts";
import type { ClientEnvironment } from "./connection/runtime.ts";
import { createAppRouter } from "./router.ts";

const HTTP_BASE_URL = "http://127.0.0.1:3773";

const DESCRIPTOR: ExecutionEnvironmentDescriptor = {
  environmentId: EnvironmentId.make("environment-1"),
  label: "Studio Mac",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.1.0",
  protocolVersion: 1,
};

const GROCERIES: Note = {
  id: NoteId.make("groceries"),
  title: "Groceries",
  body: "Oat milk",
  pinned: false,
  createdAt: "2026-03-01T09:00:00.000Z",
  updatedAt: "2026-03-01T09:00:00.000Z",
};

const ACCESS: AuthAccessSnapshot = { pairingLinks: [], clientSessions: [] };

const unused = (name: string) => () => Effect.die(new Error(`${name} is not part of this test.`));

/** A connected client whose server holds one note and is never written to. */
const client: ClientEnvironment = {
  backend: { httpBaseUrl: HTTP_BASE_URL, auth: cookieAuth, desktop: false },
  descriptor: DESCRIPTOR,
  connectionStateAtom: Atom.make({
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    phase: "connected",
    generation: 1,
  }),
  notes: {
    notesAtom: Atom.make(AsyncResult.success<ReadonlyArray<Note>>([GROCERIES])),
    createNote: Atom.fn(unused("createNote")),
    updateNote: Atom.fn(unused("updateNote")),
    deleteNote: Atom.fn(unused("deleteNote")),
  },
  authAccessAtom: Atom.make(AsyncResult.success(ACCESS)),
  retryConnectionAtom: Atom.fn(unused("retryConnection")),
};

const SIGNED_IN: AppSession = {
  status: "signed-in",
  client,
  role: "owner",
  scopes: ["app:read", "app:write", "auth:manage"],
};

const SIGNED_OUT: AppSession = { status: "signed-out", httpBaseUrl: HTTP_BASE_URL, error: null };

async function renderApp(session: AppSession, path: string): Promise<Screen> {
  const registry = AtomRegistry.make();
  onTestFinished(() => registry.dispose());
  const router = createAppRouter(session, createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  const screen = await render(
    <RegistryContext value={registry}>
      <RouterProvider router={router} />
    </RegistryContext>,
    { router: false },
  );
  return { ...screen, router };
}

describe("app routes", () => {
  it("sends a signed-out browser to sign-in", async () => {
    await using screen = await renderApp(SIGNED_OUT, "/settings");

    await expect.element(screen.getByRole("heading", { name: "Sign in" })).toBeVisible();
    expect(screen.router?.state.location.pathname).toBe("/pair");
  });

  it("opens the notes list when the note in the address is malformed", async () => {
    await using screen = await renderApp(SIGNED_IN, "/?note=%20%20");

    await expect.element(screen.getByText("Select a note, or create a new one.")).toBeVisible();
    await expect.element(screen.getByRole("option", { name: "Groceries" })).toBeVisible();
    await expect
      .element(screen.getByRole("heading", { name: "Something went wrong" }))
      .not.toBeInTheDocument();
  });

  it("moves between notes and settings from the main navigation", async () => {
    await using screen = await renderApp(SIGNED_IN, "/");
    const nav = screen.getByRole("navigation", { name: "Main" });

    await nav.getByRole("link", { name: "Settings" }).click();
    await expect.element(screen.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
    expect(screen.router?.state.location.pathname).toBe("/settings");

    await nav.getByRole("link", { name: "Notes" }).click();
    await expect.element(screen.getByRole("option", { name: "Groceries" })).toBeVisible();
    expect(screen.router?.state.location.pathname).toBe("/");
  });

  it("asks before the main navigation leaves unsaved edits", async () => {
    await using screen = await renderApp(SIGNED_IN, "/?note=groceries");
    const body = screen.getByLabelText("Note body");
    const settings = screen.getByRole("navigation", { name: "Main" }).getByRole("link", {
      name: "Settings",
    });
    await body.fill("Oat milk and bread");

    await settings.click();
    const dialog = page.getByRole("alertdialog", { name: "Discard unsaved changes?" });
    await dialog.getByRole("button", { name: "Keep editing" }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(body).toHaveValue("Oat milk and bread");
    expect(screen.router?.state.location.pathname).toBe("/");

    await settings.click();
    await dialog.getByRole("button", { name: "Discard changes" }).click();
    await expect.element(screen.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
    expect(screen.router?.state.location.pathname).toBe("/settings");
  });
});
