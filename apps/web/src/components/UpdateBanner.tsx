import { useAtomValue } from "@effect/atom-react";
import type { DesktopBridge, DesktopUpdateState } from "@starter/contracts";
import { Button } from "@ui-sdk/react/button";
import type { ReactNode } from "react";

import { desktopUpdateStateAtom } from "../desktop/updates.ts";

function updateContent(state: DesktopUpdateState, bridge: DesktopBridge): ReactNode {
  switch (state.status) {
    case "available":
      return (
        <>
          <p className="m-0">Version {state.availableVersion} is available.</p>
          <Button data-variant="solid" onClick={() => bridge.downloadUpdate()}>
            Download update
          </Button>
        </>
      );
    case "downloading":
      return (
        <p className="m-0">
          {`Downloading version ${state.availableVersion} (${Math.round(state.downloadPercent ?? 0)}%)`}
        </p>
      );
    case "downloaded":
      return (
        <>
          <p className="m-0">Version {state.downloadedVersion} is ready to install.</p>
          <Button data-variant="solid" onClick={() => bridge.installUpdate()}>
            Restart to update
          </Button>
        </>
      );
    default:
      return null;
  }
}

export function UpdateBanner() {
  const state = useAtomValue(desktopUpdateStateAtom);
  const bridge = window.desktopBridge;
  const content = state === null || bridge === undefined ? null : updateContent(state, bridge);
  if (content === null) return null;
  return (
    <div
      role="status"
      className="flex items-center justify-between gap-4 border-b border-border bg-muted px-4 py-2"
    >
      {content}
    </div>
  );
}
