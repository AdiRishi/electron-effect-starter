import { redirect } from "@tanstack/react-router";

import type { AppSession } from "./gate.ts";

/** Sends a signed-out browser to the sign-in page, and gives signed-in routes their client. */
export function requireClient(session: AppSession) {
  if (session.status === "signed-out") throw redirect({ to: "/pair" });
  return { client: session.client, role: session.role, scopes: session.scopes };
}
