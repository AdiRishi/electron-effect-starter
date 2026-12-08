import { beforeEach } from "vitest";

declare global {
  var __UI_SDK_STRICT__: boolean | undefined;
}

// ui-sdk development warnings throw instead of logging, so a misused part fails its test.
globalThis.__UI_SDK_STRICT__ = true;

// Every file in one browser session shares an origin, so storage one test writes would seed the next.
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
