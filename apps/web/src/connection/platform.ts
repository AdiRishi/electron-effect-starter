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

// `change` also fires for bandwidth and latency estimates on the same network, so only a
// new connection type counts. Desktop Chromium reports no type and gets no listener.
const networkTypeChanges = (connection: NetworkInformation | undefined) => {
  const initialType = connection?.type;
  if (connection === undefined || initialType === undefined) return Stream.empty;
  return Stream.fromEventListener(connection, "change").pipe(
    Stream.map(() => connection.type),
    Stream.filter((type) => type !== undefined),
    Stream.mapAccum(
      () => initialType,
      (previous, type) => [type, type === previous ? [] : [type]] as const,
    ),
    Stream.as<Wakeups.ConnectionWakeup>("network-changed"),
  );
};

const isVisible = () => document.visibilityState === "visible";

const wakeupsLayer = Wakeups.layer({
  changes: Stream.mergeAll(
    [
      Stream.fromEventListener(document, "visibilitychange").pipe(
        Stream.filter(isVisible),
        Stream.as<Wakeups.ConnectionWakeup>("application-active"),
      ),
      // A window left visible beside another app never fires visibilitychange when refocused.
      Stream.fromEventListener(window, "focus").pipe(
        Stream.filter(isVisible),
        Stream.as<Wakeups.ConnectionWakeup>("application-focused"),
      ),
      networkTypeChanges(navigator.connection),
    ],
    { concurrency: "unbounded" },
  ),
});

export const browserPlatformLayer = Layer.mergeAll(connectivityLayer, wakeupsLayer);
