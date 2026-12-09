import { assert, it } from "@effect/vitest";
import * as Option from "effect/Option";
import { vi } from "vitest";

vi.mock("electron", () => ({}));

import { parseSafeExternalUrl } from "./ElectronShell.ts";

it("opens only web and mail links", () => {
  const results = Object.fromEntries(
    [
      "https://example.com/docs?q=1",
      "http://localhost:3773/",
      "mailto:maintainers@example.com",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,<script>alert(1)</script>",
      "electron-effect-starter://app/",
      "not a url",
      42,
    ].map((raw) => [String(raw), Option.getOrNull(parseSafeExternalUrl(raw))]),
  );

  assert.deepStrictEqual(results, {
    "https://example.com/docs?q=1": "https://example.com/docs?q=1",
    "http://localhost:3773/": "http://localhost:3773/",
    "mailto:maintainers@example.com": "mailto:maintainers@example.com",
    "javascript:alert(1)": null,
    "file:///etc/passwd": null,
    "data:text/html,<script>alert(1)</script>": null,
    "electron-effect-starter://app/": null,
    "not a url": null,
    "42": null,
  });
});
