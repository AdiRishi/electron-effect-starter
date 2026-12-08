import { useAtomSet } from "@effect/atom-react";
import { Link, useNavigate } from "@tanstack/react-router";
import { Button } from "@ui-sdk/react/button";
import { OverlayHost } from "@ui-sdk/react/overlays";
import { toast } from "@ui-sdk/react/toast";
import { type ReactNode, useEffect } from "react";

import { signOut } from "../auth/http.ts";
import type { ClientEnvironment } from "../connection/runtime.ts";
import { errorMessage } from "../errorMessage.ts";
import { ConnectionStatusBadge } from "./ConnectionStatusBadge.tsx";
import { NEW_NOTE_INPUT } from "./NotesWorkspace.tsx";
import { UpdateBanner } from "./UpdateBanner.tsx";

const NAV_LINK_CLASS = "border-transparent no-underline data-[status=active]:bg-muted";

function DesktopMenuActions(props: { readonly client: ClientEnvironment }) {
  const navigate = useNavigate();
  const createNote = useAtomSet(props.client.notes.createNote, { mode: "promise" });

  // oxlint-disable-next-line starter/no-unreasoned-state-sync -- subscribes to the native menu's IPC events while the shell is mounted.
  useEffect(() => {
    const bridge = window.desktopBridge;
    if (bridge === undefined) return;
    return bridge.onMenuAction((action) => {
      if (action === "open-settings") {
        void navigate({ to: "/settings" });
        return;
      }
      createNote(NEW_NOTE_INPUT).then(
        (note) => navigate({ to: "/", search: { note: note.id } }),
        (error: unknown) => toast.error(errorMessage(error)),
      );
    });
  }, [navigate, createNote]);

  return null;
}

export function AppShell(props: {
  readonly client: ClientEnvironment;
  readonly children: ReactNode;
}) {
  const { client } = props;

  const signOutAndLeave = () =>
    signOut(client.backend).then(
      () => window.location.assign("/pair"),
      (error: unknown) => {
        toast.error(errorMessage(error));
      },
    );

  return (
    <div className="flex h-full flex-col">
      <header className="flex h-12 shrink-0 items-center gap-4 border-b border-border px-4">
        <span className="font-semibold">Electron Effect Starter</span>
        <nav aria-label="Main" className="flex items-center gap-1">
          <Button className={NAV_LINK_CLASS} render={<Link to="/" />}>
            Notes
          </Button>
          <Button className={NAV_LINK_CLASS} render={<Link to="/settings" />}>
            Settings
          </Button>
        </nav>
        <div className="ms-auto flex min-w-0 items-center gap-3">
          <ConnectionStatusBadge client={client} />
          {!client.backend.desktop && <Button onClick={signOutAndLeave}>Sign out</Button>}
        </div>
      </header>
      <UpdateBanner />
      <div className="min-h-0 flex-1">{props.children}</div>
      <DesktopMenuActions client={client} />
      <OverlayHost />
    </div>
  );
}
