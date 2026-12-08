import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type { SupervisorConnectionState } from "@starter/client-runtime/connection";
import { Button } from "@ui-sdk/react/button";

import type { ClientEnvironment } from "../connection/runtime.ts";

type ConnectionTone = "connected" | "connecting" | "reconnecting" | "blocked";

const TONE_LABEL: Record<ConnectionTone, string> = {
  connected: "Connected",
  connecting: "Connecting",
  reconnecting: "Reconnecting",
  blocked: "Blocked",
};

const TONE_DOT: Record<ConnectionTone, string> = {
  connected: "bg-emerald-600 dark:bg-emerald-400",
  connecting: "bg-amber-500",
  reconnecting: "bg-amber-500",
  blocked: "bg-destructive",
};

function connectionTone(state: SupervisorConnectionState): ConnectionTone {
  switch (state.phase) {
    case "connected":
      return "connected";
    case "blocked":
      return "blocked";
    case "available":
    case "connecting":
      return state.generation === 0 ? "connecting" : "reconnecting";
    case "backoff":
    case "offline":
      return "reconnecting";
  }
}

export function ConnectionStatusBadge(props: { readonly client: ClientEnvironment }) {
  const state = useAtomValue(props.client.context.connectionStateAtom);
  const retryConnection = useAtomSet(props.client.retryConnectionAtom);
  const tone = connectionTone(state);
  const canRetry =
    state.phase === "backoff" || state.phase === "blocked" || state.phase === "offline";

  return (
    <div className="flex min-w-0 items-center gap-2">
      <span
        role="status"
        data-tone={tone}
        className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border px-2 py-0.5 text-xs font-medium"
      >
        <span aria-hidden="true" className={`size-2 rounded-full ${TONE_DOT[tone]}`} />
        {TONE_LABEL[tone]}
      </span>
      {tone === "blocked" && state.lastFailure !== null && (
        <span className="truncate text-xs text-muted-foreground">{state.lastFailure.message}</span>
      )}
      {canRetry && <Button onClick={() => retryConnection()}>Retry connection</Button>}
    </div>
  );
}
