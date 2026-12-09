import "./index.css";

import { RegistryContext, scheduleTask } from "@effect/atom-react";
import { RouterProvider } from "@tanstack/react-router";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { resolveAppSession } from "./auth/gate.ts";
import { handleChunkLoadErrors } from "./chunkReloadGuard.ts";
import { StartupError } from "./components/StartupError.tsx";
import { errorMessage } from "./errorMessage.ts";
import { createAppRouter } from "./router.ts";
import { themePreferenceAtom } from "./theme/theme.ts";

handleChunkLoadErrors();

const registry = AtomRegistry.make({ scheduleTask, defaultIdleTTL: 400 });
// public/theme-boot.js applies a browser's saved theme before the first paint. Mounting the
// preference here keeps it applied on every route, and asks the desktop main process for its own.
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
