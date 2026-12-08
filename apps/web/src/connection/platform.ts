import { Connectivity, type NetworkStatus, Wakeups } from "@starter/client-runtime/connection";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

const currentNetworkStatus = (): NetworkStatus => (navigator.onLine ? "online" : "offline");

const connectivityLayer = Connectivity.layer({
  status: Effect.sync(currentNetworkStatus),
  changes: Stream.merge(
    Stream.fromEventListener(window, "online"),
    Stream.fromEventListener(window, "offline"),
  ).pipe(Stream.map(currentNetworkStatus)),
});

const networkTypeChanges = (connection: NetworkInformation | undefined) =>
  connection === undefined
    ? Stream.empty
    : Stream.fromEventListener(connection, "change").pipe(
        Stream.map(() => connection.type),
        Stream.changes,
        Stream.as<Wakeups.ConnectionWakeup>("network-changed"),
      );

const wakeupsLayer = Wakeups.layer({
  changes: Stream.mergeAll(
    [
      Stream.fromEventListener(document, "visibilitychange").pipe(
        Stream.filter(() => document.visibilityState === "visible"),
        Stream.as<Wakeups.ConnectionWakeup>("application-active"),
      ),
      Stream.fromEventListener(window, "focus").pipe(
        Stream.as<Wakeups.ConnectionWakeup>("application-focused"),
      ),
      networkTypeChanges(navigator.connection),
    ],
    { concurrency: "unbounded" },
  ),
});

export const browserPlatformLayer = Layer.mergeAll(connectivityLayer, wakeupsLayer);
