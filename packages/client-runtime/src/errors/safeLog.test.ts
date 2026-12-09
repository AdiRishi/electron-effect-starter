import { describe, expect, it } from "@effect/vitest";

import { safeErrorLogAttributes } from "./safeLog.ts";

describe("safeErrorLogAttributes", () => {
  it("keeps correlation and stack frames without messages, credentials, or query strings", () => {
    const cause = Object.assign(new Error("nested-cause-secret-sentinel"), {
      traceId: "trace-safe-123",
    });
    const error = Object.assign(
      new Error("Could not open wss://host.test/ws?wsTicket=ticket-secret", { cause }),
      { _tag: "ConnectionTransientError" },
    );
    error.stack = [
      "ConnectionTransientError: Could not open wss://host.test/ws?wsTicket=ticket-secret",
      "    at connect (https://user:password@example.com/session.ts?wsTicket=ticket-secret#part)",
      "    at loadNotes (http://localhost:5173/src/notes.ts?t=1730700000000:162:7)",
      "subscribe@https://example.com/app.js?token=secret:12:5",
    ].join("\n");

    const attributes = safeErrorLogAttributes(error);

    expect(attributes).toEqual({
      errorType: "error",
      errorName: "Error",
      errorTag: "ConnectionTransientError",
      traceId: "trace-safe-123",
      stack: [
        "    at connect (https://example.com/session.ts)",
        "    at loadNotes (http://localhost:5173/src/notes.ts:162:7)",
        "subscribe@https://example.com/app.js:12:5",
      ].join("\n"),
    });
    const logged = Object.values(attributes).join("\n");
    for (const secret of [
      "ticket-secret",
      "nested-cause-secret-sentinel",
      "user:password",
      "token=secret",
    ]) {
      expect(logged).not.toContain(secret);
    }
  });

  it("does not trust an arbitrary object's tag, message, or trace id", () => {
    expect(
      safeErrorLogAttributes({
        _tag: "payload secret",
        message: "message-secret-sentinel",
        cause: { traceId: "trace id with unsafe whitespace" },
      }),
    ).toEqual({ errorType: "object" });
  });
});
