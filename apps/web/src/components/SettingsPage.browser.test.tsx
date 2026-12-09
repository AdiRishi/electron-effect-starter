import { RegistryContext } from "@effect/atom-react";
import {
  type AuthAccessSnapshot,
  type AuthClientSession,
  AuthSessionId,
  EnvironmentId,
  type ExecutionEnvironmentDescriptor,
} from "@starter/contracts";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, onTestFinished } from "vitest";
import { page } from "vitest/browser";

import { render, stubGlobal } from "../../test/render.tsx";
import { cookieAuth } from "../connection/backend.ts";
import { SettingsPage, type SettingsPageProps } from "./SettingsPage.tsx";

const HTTP_BASE_URL = "http://127.0.0.1:3773";

const DESCRIPTOR: ExecutionEnvironmentDescriptor = {
  environmentId: EnvironmentId.make("environment-1"),
  label: "Studio Mac",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.1.0",
  protocolVersion: 1,
};

const session = (
  id: string,
  fields: Partial<AuthClientSession> & Pick<AuthClientSession, "client">,
): AuthClientSession => ({
  sessionId: AuthSessionId.make(id),
  subject: "owner",
  role: "client",
  scopes: ["app:read", "app:write"],
  method: "browser-session-cookie",
  issuedAt: DateTime.makeUnsafe("2026-03-01T09:00:00.000Z"),
  expiresAt: DateTime.makeUnsafe("2026-04-01T09:00:00.000Z"),
  lastConnectedAt: null,
  connected: false,
  current: false,
  ...fields,
});

const ACCESS: AuthAccessSnapshot = {
  pairingLinks: [],
  clientSessions: [
    session("desktop", {
      role: "owner",
      scopes: ["app:read", "app:write", "auth:manage"],
      method: "bearer-session-token",
      client: { label: "Desktop app", deviceType: "desktop" },
      connected: true,
      current: true,
    }),
    session("laptop-browser", {
      client: { deviceType: "desktop", browser: "Firefox", os: "Linux" },
    }),
  ],
};

/** The server's access endpoints: a revoke removes the session from the live list it pushes. */
class FakeAccessServer {
  readonly accessAtom = Atom.make(AsyncResult.success(ACCESS));
  readonly revoked: Array<string> = [];

  constructor(private readonly registry: AtomRegistry.AtomRegistry) {}

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const { pathname } = new URL(String(input));
    if (pathname === "/api/auth/sessions/revoke") {
      const { sessionId } = await new Response(init?.body).json();
      this.revoked.push(sessionId);
      const current = AsyncResult.getOrThrow(this.registry.get(this.accessAtom));
      this.registry.set(
        this.accessAtom,
        AsyncResult.success({
          ...current,
          clientSessions: current.clientSessions.filter((item) => item.sessionId !== sessionId),
        }),
      );
      return new Response(null, { status: 204 });
    }
    if (pathname === "/api/auth/pairing-links") {
      return Response.json({
        id: "link-1",
        credential: "one-time-credential",
        scopes: ["app:read", "app:write"],
        expiresAt: "2026-03-01T09:05:00.000Z",
      });
    }
    return new Response(null, { status: 404 });
  };
}

async function renderSettings(props: Pick<SettingsPageProps, "role" | "scopes">) {
  const registry = AtomRegistry.make();
  onTestFinished(() => registry.dispose());
  const server = new FakeAccessServer(registry);
  const restoreFetch = stubGlobal("fetch", server.fetch);
  onTestFinished(() => restoreFetch[Symbol.dispose]());
  const client: SettingsPageProps["client"] = {
    backend: { httpBaseUrl: HTTP_BASE_URL, auth: cookieAuth, desktop: false },
    descriptor: DESCRIPTOR,
    authAccessAtom: server.accessAtom,
  };
  const screen = await render(
    <RegistryContext value={registry}>
      <SettingsPage client={client} {...props} />
    </RegistryContext>,
  );
  return { screen, server };
}

describe("SettingsPage", () => {
  it("hides access management from a session without auth:manage", async () => {
    const { screen } = await renderSettings({ role: "client", scopes: ["app:read", "app:write"] });
    await using _screen = screen;

    await expect
      .element(
        screen.getByText("Only the owner can create sign-in links and sign other sessions out."),
      )
      .toBeVisible();
    await expect.element(screen.getByRole("heading", { name: "Server" })).toBeVisible();
    await expect
      .element(screen.getByRole("heading", { name: "Browser sign-in" }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("heading", { name: "Active sessions" }))
      .not.toBeInTheDocument();
  });

  it("lets the owner create a sign-in link", async () => {
    const { screen } = await renderSettings({
      role: "owner",
      scopes: ["app:read", "app:write", "auth:manage"],
    });
    await using _screen = screen;

    await screen.getByRole("button", { name: "Create sign-in link" }).click();

    await expect
      .element(screen.getByLabelText("Sign-in link"))
      .toHaveValue(`${HTTP_BASE_URL}/pair#token=one-time-credential`);
  });

  it("lets the owner revoke another session after confirming", async () => {
    const { screen, server } = await renderSettings({
      role: "owner",
      scopes: ["app:read", "app:write", "auth:manage"],
    });
    await using _screen = screen;
    await expect.element(screen.getByText("Desktop app (this window)")).toBeVisible();

    await screen.getByRole("button", { name: "Revoke Firefox on Linux" }).click();
    await page.getByRole("button", { name: "Sign it out" }).click();

    await expect.element(screen.getByText("Firefox on Linux")).not.toBeInTheDocument();
    expect(server.revoked).toEqual(["laptop-browser"]);
    await expect.element(screen.getByText("Desktop app (this window)")).toBeVisible();
  });
});
