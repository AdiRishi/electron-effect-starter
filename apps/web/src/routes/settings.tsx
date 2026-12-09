import { createFileRoute } from "@tanstack/react-router";

import { requireClient } from "../auth/guards.ts";
import { SettingsPage } from "../components/SettingsPage.tsx";

export const Route = createFileRoute("/settings")({
  beforeLoad: ({ context }) => requireClient(context.session),
  component: SettingsRoute,
});

function SettingsRoute() {
  const { client, role, scopes } = Route.useRouteContext();
  return <SettingsPage client={client} role={role} scopes={scopes} />;
}
