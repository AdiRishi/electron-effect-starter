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

export interface AuthAccessState {
  readonly revision: number;
  readonly access: AuthAccessSnapshot;
}

function upsertByKey<A>(
  values: ReadonlyArray<A>,
  next: A,
  key: (value: A) => string,
): ReadonlyArray<A> {
  const nextKey = key(next);
  return [...values.filter((value) => key(value) !== nextKey), next];
}

/**
 * A snapshot replaces everything, including the revision, because each
 * subscription counts again from zero. A change at or below the current
 * revision was already applied.
 */
export function applyAuthAccessStreamEvent(
  current: AuthAccessState | undefined,
  event: AuthAccessStreamEvent,
): AuthAccessState | undefined {
  if (event.type === "snapshot") return { revision: event.revision, access: event.payload };
  if (current === undefined || event.revision <= current.revision) return current;
  const { access } = current;
  switch (event.type) {
    case "pairingLinkUpserted":
      return {
        revision: event.revision,
        access: {
          ...access,
          pairingLinks: upsertByKey(access.pairingLinks, event.payload, (value) => value.id),
        },
      };
    case "pairingLinkRemoved":
      return {
        revision: event.revision,
        access: {
          ...access,
          pairingLinks: access.pairingLinks.filter((value) => value.id !== event.payload.id),
        },
      };
    case "clientUpserted":
      return {
        revision: event.revision,
        access: {
          ...access,
          clientSessions: upsertByKey(
            access.clientSessions,
            event.payload,
            (value) => value.sessionId,
          ),
        },
      };
    case "clientRemoved":
      return {
        revision: event.revision,
        access: {
          ...access,
          clientSessions: access.clientSessions.filter(
            (value) => value.sessionId !== event.payload.sessionId,
          ),
        },
      };
  }
}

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
          (): AuthAccessState | undefined => undefined,
          (current, event) => {
            const next = applyAuthAccessStreamEvent(current, event);
            return [next, next === undefined || next === current ? [] : [next.access]] as const;
          },
        ),
      ),
    )
    .pipe(Atom.withLabel("client-runtime:auth-access"));
}
