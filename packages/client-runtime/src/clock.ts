import type { EnvironmentId } from "@starter/contracts";

// How far each environment's clock runs ahead of this one.
const serverClockOffsets = new Map<EnvironmentId, number>();

/**
 * The host stamped `serverTimeMs` between the request and its reply, so the
 * offset lies within that window. Keep the one nearest 0, so clocks that agree
 * read as 0 instead of shifting every timestamp by network latency.
 */
export function recordServerClock(
  environmentId: EnvironmentId,
  sample: {
    readonly serverTimeMs: number;
    readonly requestedAtMs: number;
    readonly receivedAtMs: number;
  },
): void {
  const { serverTimeMs, requestedAtMs, receivedAtMs } = sample;
  serverClockOffsets.set(
    environmentId,
    serverTimeMs > receivedAtMs
      ? serverTimeMs - receivedAtMs
      : serverTimeMs < requestedAtMs
        ? serverTimeMs - requestedAtMs
        : 0,
  );
}

/** Converts client epoch milliseconds to the environment's clock. */
export function toServerClock(environmentId: EnvironmentId, clientMs: number): number {
  return clientMs + (serverClockOffsets.get(environmentId) ?? 0);
}
