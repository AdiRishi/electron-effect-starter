import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import type * as Stream from "effect/Stream";

export type ConnectionWakeup = "application-active" | "application-focused" | "network-changed";

export function resetsRetryBackoff(reason: ConnectionWakeup): boolean {
  return reason === "application-active" || reason === "network-changed";
}

// Focus fires on every window switch; any wakeup would arm a running probe's silent-socket check.
export function reachesConnectionSupervisor(reason: ConnectionWakeup): boolean {
  return reason !== "application-focused";
}

export class ConnectionWakeups extends Context.Service<
  ConnectionWakeups,
  {
    readonly changes: Stream.Stream<ConnectionWakeup>;
  }
>()("@starter/client-runtime/connection/wakeups/ConnectionWakeups") {}

export const layer = (service: ConnectionWakeups["Service"]) =>
  Layer.succeed(ConnectionWakeups, ConnectionWakeups.of(service));
