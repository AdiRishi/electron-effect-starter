import { type AuthClientSession, AuthSessionId } from "@starter/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { type AuthAccessState, applyAuthAccessStreamEvent } from "./auth.ts";

const at = DateTime.makeUnsafe("2026-12-09T00:00:00.000Z");

const client = (id: string): AuthClientSession => ({
  sessionId: AuthSessionId.make(id),
  subject: "owner",
  role: "client",
  scopes: ["app:read"],
  method: "browser-session-cookie",
  client: { deviceType: "desktop" },
  issuedAt: at,
  expiresAt: at,
  lastConnectedAt: null,
  connected: true,
  current: false,
});

const sessionIds = (state: AuthAccessState | undefined) =>
  state?.access.clientSessions.map((session) => session.sessionId);

describe("applyAuthAccessStreamEvent", () => {
  it("keeps a removed session removed when an older upsert arrives after the removal", () => {
    const events = [
      {
        version: 1,
        revision: 0,
        type: "snapshot",
        payload: { pairingLinks: [], clientSessions: [client("a")] },
      },
      {
        version: 1,
        revision: 2,
        type: "clientRemoved",
        payload: { sessionId: client("a").sessionId },
      },
      { version: 1, revision: 1, type: "clientUpserted", payload: client("a") },
    ] as const;

    const state = events.reduce(applyAuthAccessStreamEvent, undefined);

    expect(sessionIds(state)).toEqual([]);
    expect(state?.revision).toBe(2);
  });

  it("takes a snapshot's sessions and revision even when its revision is lower", () => {
    const events = [
      {
        version: 1,
        revision: 0,
        type: "snapshot",
        payload: { pairingLinks: [], clientSessions: [client("a")] },
      },
      { version: 1, revision: 5, type: "clientUpserted", payload: client("b") },
      // A new subscription counts its revisions from zero again.
      {
        version: 1,
        revision: 0,
        type: "snapshot",
        payload: { pairingLinks: [], clientSessions: [client("c")] },
      },
      { version: 1, revision: 1, type: "clientUpserted", payload: client("d") },
    ] as const;

    const state = events.reduce(applyAuthAccessStreamEvent, undefined);

    expect(sessionIds(state)).toEqual(["c", "d"]);
    expect(state?.revision).toBe(1);
  });

  it("ignores changes that arrive before the first snapshot", () => {
    expect(
      applyAuthAccessStreamEvent(undefined, {
        version: 1,
        revision: 1,
        type: "clientUpserted",
        payload: client("a"),
      }),
    ).toBeUndefined();
  });
});
