import { RegistryContext } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionBlockedError,
  type ConnectionBlockedReason,
  type SupervisorConnectionState,
} from "@starter/client-runtime/connection";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, onTestFinished } from "vitest";

import { render } from "../../test/render.tsx";
import { cookieAuth } from "../connection/backend.ts";
import { ConnectionStatusBadge } from "./ConnectionStatusBadge.tsx";

const blocked = (reason: ConnectionBlockedReason, detail: string): SupervisorConnectionState => ({
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  phase: "blocked",
  generation: 1,
  lastFailure: new ConnectionBlockedError({ reason, detail }),
});

async function renderBadge(state: SupervisorConnectionState, options: { desktop: boolean }) {
  const registry = AtomRegistry.make();
  onTestFinished(() => registry.dispose());
  const client = {
    backend: { httpBaseUrl: "http://127.0.0.1:3773", auth: cookieAuth, desktop: options.desktop },
    connectionStateAtom: Atom.make(state),
    retryConnectionAtom: Atom.fn(() => Effect.void),
  };
  return render(
    <RegistryContext value={registry}>
      <ConnectionStatusBadge client={client} />
    </RegistryContext>,
  );
}

describe("ConnectionStatusBadge", () => {
  it("sends a browser whose session was rejected back to sign-in", async () => {
    await using screen = await renderBadge(
      blocked("authentication", "The session is no longer valid."),
      { desktop: false },
    );

    await expect.element(screen.getByRole("status")).toHaveTextContent("Blocked");
    await expect.element(screen.getByText("The session is no longer valid.")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Sign in again" })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Retry connection" }))
      .not.toBeInTheDocument();
  });

  it("retries in the desktop app, which renews its own session", async () => {
    await using screen = await renderBadge(
      blocked("authentication", "The session is no longer valid."),
      { desktop: true },
    );

    await expect.element(screen.getByRole("button", { name: "Retry connection" })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Sign in again" }))
      .not.toBeInTheDocument();
  });

  it("offers a reload when the server speaks another protocol", async () => {
    await using screen = await renderBadge(
      blocked("unsupported", "The server speaks protocol version 2."),
      { desktop: false },
    );

    await expect.element(screen.getByRole("button", { name: "Reload" })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Retry connection" }))
      .not.toBeInTheDocument();
  });
});
