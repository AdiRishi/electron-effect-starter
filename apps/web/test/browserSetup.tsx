import { OverlayHost } from "@ui-sdk/react/overlays";
import { createRoot } from "react-dom/client";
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

// The app's shell always renders one overlay host, and the global toaster registers with it once
// per page, so a host that unmounted with one test would leave the next test's toasts unrendered.
const overlayHost = document.createElement("div");
document.body.append(overlayHost);
createRoot(overlayHost).render(<OverlayHost />);
