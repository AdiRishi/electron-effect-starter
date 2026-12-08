import {
  type AuthAccessSnapshot,
  type AuthAccessStreamEvent,
  WS_METHODS,
} from "@starter/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Atom from "effect/reactivity/Atom";

import { EnvironmentRpcClient } from "../rpc/client.ts";
import type { ClientRuntimeContext } from "./runtime.ts";

function upsertByKey<A>(
  values: ReadonlyArray<A>,
  next: A,
  key: (value: A) => string,
): ReadonlyArray<A> {
  const nextKey = key(next);
  return [...values.filter((value) => key(value) !== nextKey), next];
}

export function applyAuthAccessStreamEvent(
  current: AuthAccessSnapshot,
  event: AuthAccessStreamEvent,
): AuthAccessSnapshot {
  switch (event.type) {
    case "snapshot":
      return event.payload;
    case "pairingLinkUpserted":
      return {
        ...current,
        pairingLinks: upsertByKey(current.pairingLinks, event.payload, (value) => value.id),
      };
    case "pairingLinkRemoved":
      return {
        ...current,
        pairingLinks: current.pairingLinks.filter((value) => value.id !== event.payload.id),
      };
    case "clientUpserted":
      return {
        ...current,
        clientSessions: upsertByKey(
          current.clientSessions,
          event.payload,
          (value) => value.sessionId,
        ),
      };
    case "clientRemoved":
      return {
        ...current,
        clientSessions: current.clientSessions.filter(
          (value) => value.sessionId !== event.payload.sessionId,
        ),
      };
  }
}

export const EMPTY_AUTH_ACCESS_SNAPSHOT: AuthAccessSnapshot = {
  pairingLinks: [],
  clientSessions: [],
};

/** Pairing links and client sessions, live. Needs the `auth:manage` scope. */
export function createAuthAccessAtom<E>(context: ClientRuntimeContext<E>) {
  return context.runtime
    .atom(
      Stream.unwrap(
        EnvironmentRpcClient.pipe(
          Effect.map((rpc) => rpc.subscribe(WS_METHODS.subscribeAuthAccess, {})),
        ),
      ).pipe(
        Stream.mapAccum(
          () => EMPTY_AUTH_ACCESS_SNAPSHOT,
          (current, event) => {
            const next = applyAuthAccessStreamEvent(current, event);
            return [next, [next]] as const;
          },
        ),
      ),
    )
    .pipe(Atom.withLabel("client-runtime:auth-access"));
}
