import { describe, expect, it, vi } from "vitest";

import { isChunkLoadError, reloadOnceForChunkLoadError } from "./chunkReloadGuard.ts";

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
    clear: () => values.clear(),
    key: (index) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
  };
}

describe("reloadOnceForChunkLoadError", () => {
  it("reloads once for a build and lets the next failure surface", () => {
    const storage = memoryStorage();
    const reload = vi.fn();

    expect(reloadOnceForChunkLoadError(() => storage, reload, "build-a")).toBe(true);
    expect(reloadOnceForChunkLoadError(() => storage, reload, "build-a")).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("reloads again after a newer build", () => {
    const storage = memoryStorage();
    const reload = vi.fn();

    reloadOnceForChunkLoadError(() => storage, reload, "build-a");

    expect(reloadOnceForChunkLoadError(() => storage, reload, "build-b")).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("never reloads when storage is unavailable", () => {
    const reload = vi.fn();
    const blocked = () => {
      throw new DOMException("Access denied", "SecurityError");
    };

    expect(reloadOnceForChunkLoadError(blocked, reload, "build-a")).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });
});

describe("isChunkLoadError", () => {
  it.each([
    ["Failed to fetch dynamically imported module: http://localhost/assets/a.js", true],
    ["Importing a module script failed.", true],
    ["Cannot read properties of undefined", false],
  ])("%s", (message, expected) => {
    expect(isChunkLoadError(new TypeError(message))).toBe(expected);
  });
});
