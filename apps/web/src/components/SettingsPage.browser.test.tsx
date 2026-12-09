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
  pairingLinks: [
    {
      id: "link-old",
      label: "Browser sign-in link",
      scopes: ["app:read", "app:write"],
      createdAt: DateTime.makeUnsafe("2026-03-01T08:55:00.000Z"),
      expiresAt: DateTime.makeUnsafe("2026-03-01T09:00:00.000Z"),
    },
  ],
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

/**
 * The server's access endpoints: a revoke removes the session or link from the live list it
 * pushes. Set `revokeStatus` to make every revoke fail with that status.
 */
class FakeAccessServer {
  readonly accessAtom = Atom.make(AsyncResult.success(ACCESS));
  readonly revoked: Array<string> = [];
  revokeStatus: number | null = null;

  constructor(private readonly registry: AtomRegistry.AtomRegistry) {}

  private publish(change: (access: AuthAccessSnapshot) => AuthAccessSnapshot) {
    const current = AsyncResult.getOrThrow(this.registry.get(this.accessAtom));
    this.registry.set(this.accessAtom, AsyncResult.success(change(current)));
  }

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const { pathname } = new URL(String(input));
    if (pathname === "/api/auth/sessions/revoke") {
      if (this.revokeStatus !== null) return new Response(null, { status: this.revokeStatus });
      const { sessionId } = await new Response(init?.body).json();
      this.revoked.push(sessionId);
      this.publish((access) => ({
        ...access,
        clientSessions: access.clientSessions.filter((item) => item.sessionId !== sessionId),
      }));
      return new Response(null, { status: 204 });
    }
    if (pathname === "/api/auth/pairing-links/revoke") {
      if (this.revokeStatus !== null) return new Response(null, { status: this.revokeStatus });
      const { id } = await new Response(init?.body).json();
      this.revoked.push(id);
      this.publish((access) => ({
        ...access,
        pairingLinks: access.pairingLinks.filter((item) => item.id !== id),
      }));
      return Response.json({ revoked: true });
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
    await expect.element(screen.getByRole("heading", { name: "Active sessions" })).toHaveFocus();
  });

  it("keeps the revoke dialog open and shows why the revoke failed", async () => {
    const { screen, server } = await renderSettings({
      role: "owner",
      scopes: ["app:read", "app:write", "auth:manage"],
    });
    await using _screen = screen;
    server.revokeStatus = 500;

    await screen.getByRole("button", { name: "Revoke Firefox on Linux" }).click();
    await page.getByRole("button", { name: "Sign it out" }).click();

    const dialog = page.getByRole("alertdialog", { name: "Revoke Firefox on Linux?" });
    await expect
      .element(dialog.getByRole("alert"))
      .toHaveTextContent("http://127.0.0.1:3773/api/auth/sessions/revoke returned status 500.");
    await expect.element(dialog).toBeVisible();
    expect(server.revoked).toEqual([]);
  });

  it("lists unused sign-in links and revokes one", async () => {
    const { screen, server } = await renderSettings({
      role: "owner",
      scopes: ["app:read", "app:write", "auth:manage"],
    });
    await using _screen = screen;
    const revoke = screen.getByRole("button", { name: /^Revoke Browser sign-in link, expires / });
    await expect.element(revoke).toBeVisible();

    await revoke.click();

    await expect.element(revoke).not.toBeInTheDocument();
    expect(server.revoked).toEqual(["link-old"]);
    await expect.element(screen.getByRole("button", { name: "Create sign-in link" })).toHaveFocus();
  });

  it("keeps a sign-in link and shows why its revoke failed", async () => {
    const { screen, server } = await renderSettings({
      role: "owner",
      scopes: ["app:read", "app:write", "auth:manage"],
    });
    await using _screen = screen;
    server.revokeStatus = 500;

    const revoke = screen.getByRole("button", { name: /^Revoke Browser sign-in link, expires / });
    await revoke.click();

    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent(
        "http://127.0.0.1:3773/api/auth/pairing-links/revoke returned status 500.",
      );
    await expect.element(revoke).toBeVisible();
  });
});
