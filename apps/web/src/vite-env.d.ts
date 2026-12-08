/// <reference types="vite/client" />

import type { DesktopBridge } from "@starter/contracts";

declare global {
  interface Window {
    readonly desktopBridge?: DesktopBridge;
  }

  interface NetworkInformation extends EventTarget {
    readonly type?: string;
  }

  interface Navigator {
    readonly connection?: NetworkInformation;
  }
}
