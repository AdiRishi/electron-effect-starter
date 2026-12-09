import "./index.css";

import { RegistryContext, scheduleTask } from "@effect/atom-react";
import { createRouter, RouterProvider } from "@tanstack/react-router";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { type AppSession, resolveAppSession } from "./auth/gate.ts";
import { handleChunkLoadErrors } from "./chunkReloadGuard.ts";
import { StartupError } from "./components/StartupError.tsx";
import { errorMessage } from "./errorMessage.ts";
import { routeTree } from "./routeTree.gen.ts";
import { themePreferenceAtom } from "./theme/theme.ts";

function createAppRouter(session: AppSession) {
  return createRouter({ routeTree, context: { session }, defaultPreload: "intent" });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}

handleChunkLoadErrors();

const registry = AtomRegistry.make({ scheduleTask, defaultIdleTTL: 400 });
// Applies the saved theme before the first paint, on every route.
registry.mount(themePreferenceAtom);

const rootElement = document.getElementById("root");
if (rootElement === null) throw new Error("index.html has no #root element.");
const root = createRoot(rootElement);

resolveAppSession().then(
  (session) => {
    root.render(
      <StrictMode>
        <RegistryContext value={registry}>
          <RouterProvider router={createAppRouter(session)} />
        </RegistryContext>
      </StrictMode>,
    );
  },
  (error: unknown) => {
    root.render(
      <StrictMode>
        <StartupError message={errorMessage(error)} />
      </StrictMode>,
    );
  },
);
