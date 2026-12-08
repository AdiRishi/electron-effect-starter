import { createRootRouteWithContext, Outlet } from "@tanstack/react-router";

import type { AppSession } from "../auth/gate.ts";
import { AppShell } from "../components/AppShell.tsx";

export interface RouterContext {
  readonly session: AppSession;
}

export const Route = createRootRouteWithContext<RouterContext>()({
  component: RootLayout,
});

function RootLayout() {
  const { session } = Route.useRouteContext();
  if (session.status === "signed-out") return <Outlet />;
  return (
    <AppShell client={session.client}>
      <Outlet />
    </AppShell>
  );
}
