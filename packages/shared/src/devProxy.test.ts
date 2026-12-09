import { describe, expect, it } from "vitest";

import { isDevProxiedPath } from "./devProxy.ts";

describe("isDevProxiedPath", () => {
  it("proxies the server prefixes and paths beneath them", () => {
    expect(isDevProxiedPath("/api")).toBe(true);
    expect(isDevProxiedPath("/api/auth/session")).toBe(true);
    expect(isDevProxiedPath("/.well-known")).toBe(true);
    expect(isDevProxiedPath("/.well-known/starter/environment")).toBe(true);
    expect(isDevProxiedPath("/ws")).toBe(true);
    expect(isDevProxiedPath("/ws/")).toBe(true);
  });

  it("leaves client routes that only share a prefix's leading characters to the SPA", () => {
    expect(isDevProxiedPath("/apis")).toBe(false);
    expect(isDevProxiedPath("/api-docs")).toBe(false);
    expect(isDevProxiedPath("/wsdl")).toBe(false);
    expect(isDevProxiedPath("/.well-knownx")).toBe(false);
  });

  it("matches prefixes only at the start of the path", () => {
    expect(isDevProxiedPath("/")).toBe(false);
    expect(isDevProxiedPath("/notes/api")).toBe(false);
    expect(isDevProxiedPath("api")).toBe(false);
    expect(isDevProxiedPath("/API")).toBe(false);
  });
});
