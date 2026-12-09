import { createRouter, type RouterHistory } from "@tanstack/react-router";

import type { AppSession } from "./auth/gate.ts";
import { routeTree } from "./routeTree.gen.ts";

/** Without a `history`, the router follows the browser's address bar. */
export function createAppRouter(session: AppSession, history?: RouterHistory) {
  return createRouter({
    routeTree,
    context: { session },
    defaultPreload: "intent",
    ...(history === undefined ? {} : { history }),
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
