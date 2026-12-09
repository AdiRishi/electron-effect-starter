import * as Cause from "effect/Cause";
import { describe, expect, it } from "vitest";

import { redactCauseCredentials, redactCredentials } from "./credentialRedaction.ts";

describe("redactCredentials", () => {
  it.each([
    {
      name: "a WebSocket ticket in a URL query",
      input: "GET /ws?protocolVersion=1&wsTicket=ticket-secret&clientSurface=web",
      expected: "GET /ws?protocolVersion=1&wsTicket=<redacted>&clientSurface=web",
    },
    {
      name: "a bare query string",
      input: "wsTicket=ticket-secret&clientSurface=web",
      expected: "wsTicket=<redacted>&clientSurface=web",
    },
    {
      name: "a pairing token in a URL fragment",
      input: "open http://127.0.0.1:3773/pair#token=pairing-secret",
      expected: "open http://127.0.0.1:3773/pair#token=<redacted>",
    },
    {
      name: "a bearer token in a quoted header",
      input: "authorization: bearer eyJ2IjoxfQ.c2lnbmF0dXJlLWJ5dGVz==",
      expected: "authorization: bearer <redacted>",
    },
    {
      name: "a ticket inside JSON-encoded text",
      input: String.raw`{"message":"GET \"/ws?wsTicket=ticket-secret\" failed"}`,
      expected: String.raw`{"message":"GET \"/ws?wsTicket=<redacted>\" failed"}`,
    },
  ])("redacts $name", ({ input, expected }) => {
    expect(redactCredentials(input)).toBe(expected);
  });

  it.each([
    "GET /api?pageToken=next&subtoken=1",
    "Failed to create the local desktop bearer session.",
  ])("leaves %s unchanged", (text) => {
    expect(redactCredentials(text)).toBe(text);
  });
});

describe("redactCauseCredentials", () => {
  it("replaces a cause whose message carries a credential", () => {
    const redacted = redactCauseCredentials(
      Cause.fail(new Error("GET /ws?wsTicket=ticket-secret")),
    );
    expect(Cause.pretty(redacted)).toContain("wsTicket=<redacted>");
    expect(Cause.pretty(redacted)).not.toContain("ticket-secret");
  });

  it("returns a cause without credentials unchanged", () => {
    const cause = Cause.fail(new Error("no such note"));
    expect(redactCauseCredentials(cause)).toBe(cause);
  });
});
