import { useAtomValue } from "@effect/atom-react";
import type { DesktopBridge, DesktopUpdateState } from "@starter/contracts";
import { Button } from "@ui-sdk/react/button";
import { type ReactNode, useState } from "react";

import { desktopUpdateStateAtom } from "../desktop/updates.ts";
import { errorMessage } from "../errorMessage.ts";

type UpdateAction = (bridge: DesktopBridge) => Promise<DesktopUpdateState>;

const download: UpdateAction = (bridge) => bridge.downloadUpdate();
const install: UpdateAction = (bridge) => bridge.installUpdate();
const check: UpdateAction = (bridge) => bridge.checkForUpdates();

const ERROR_FALLBACK: Record<NonNullable<DesktopUpdateState["errorContext"]>, string> = {
  check: "Could not check for updates.",
  download: "The update could not be downloaded.",
  install: "The update could not be installed.",
};

function errorText(state: DesktopUpdateState): string {
  return (
    state.message ??
    (state.errorContext === null ? "The updater failed." : ERROR_FALLBACK[state.errorContext])
  );
}

/**
 * A failed download stays `available` and a failed install stays `downloaded`, each with a
 * message, so `error` comes only from a failed check or an updater fault.
 */
function updateContent(
  state: DesktopUpdateState,
  run: (action: UpdateAction) => Promise<void>,
): ReactNode {
  switch (state.status) {
    case "available":
      return (
        <>
          <p className="m-0">
            Version {state.availableVersion} is available.
            {state.errorContext === "download" && ` ${errorText(state)}`}
          </p>
          <Button data-variant="solid" onClick={() => run(download)}>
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
          <p className="m-0">
            Version {state.downloadedVersion} is ready to install.
            {state.errorContext === "install" && ` ${errorText(state)}`}
          </p>
          <Button data-variant="solid" onClick={() => run(install)}>
            Restart to update
          </Button>
        </>
      );
    case "error":
      return (
        <>
          <p className="m-0">{errorText(state)}</p>
          {state.canRetry && (
            // A check also restores a downloaded update that the failure left in place.
            <Button data-variant="solid" onClick={() => run(check)}>
              Retry
            </Button>
          )}
        </>
      );
    default:
      return null;
  }
}

export function UpdateBanner() {
  const state = useAtomValue(desktopUpdateStateAtom);
  const [actionError, setActionError] = useState<string | null>(null);
  const bridge = window.desktopBridge;
  if (state === null || bridge === undefined) return null;

  const run = (action: UpdateAction) =>
    action(bridge).then(
      () => setActionError(null),
      (cause: unknown) => setActionError(errorMessage(cause)),
    );

  const content = updateContent(state, run);
  if (content === null) return null;
  return (
    <div className="flex flex-col gap-1 border-b border-border bg-muted px-4 py-2">
      <div role="status" className="flex items-center justify-between gap-4">
        {content}
      </div>
      {actionError !== null && (
        <p role="alert" className="m-0 text-destructive">
          {actionError}
        </p>
      )}
    </div>
  );
}
