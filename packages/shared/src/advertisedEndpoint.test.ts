import { describe, expect, it } from "vitest";

import { deriveWsBaseUrl, normalizeHttpBaseUrl } from "./advertisedEndpoint.ts";

describe("advertisedEndpoint", () => {
  it("normalizes HTTP and WebSocket URLs to an origin base URL", () => {
    expect(normalizeHttpBaseUrl("http://127.0.0.1:3773/notes?a=1#hash")).toBe(
      "http://127.0.0.1:3773/",
    );
    expect(normalizeHttpBaseUrl("wss://example.com/ws")).toBe("https://example.com/");
  });

  it("derives matching ws and wss base URLs", () => {
    expect(deriveWsBaseUrl("http://127.0.0.1:3773/app")).toBe("ws://127.0.0.1:3773/");
    expect(deriveWsBaseUrl("https://example.com/app")).toBe("wss://example.com/");
  });
});
