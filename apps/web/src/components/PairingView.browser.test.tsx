import { describe, expect, it, vi } from "vitest";

import { render, stubGlobal } from "../../test/render.tsx";
import { PairingView } from "./PairingView.tsx";

const HTTP_BASE_URL = "http://127.0.0.1:3773";

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const signedInResponse = () =>
  jsonResponse(200, {
    authenticated: true,
    sessionId: "session-browser-1",
    role: "client",
    scopes: ["app:read", "app:write"],
    expiresAt: "2026-04-01T00:00:00.000Z",
    sessionMethod: "browser-session-cookie",
  });

const rejectedResponse = () =>
  jsonResponse(401, {
    _tag: "EnvironmentAuthInvalidError",
    code: "auth_invalid",
    reason: "invalid_credential",
    traceId: "trace-1",
  });

describe("PairingView", () => {
  it("asks for a token before it contacts the server", async () => {
    const fetch = vi.fn(async () => signedInResponse());
    using _fetch = stubGlobal("fetch", fetch);
    const onSignedIn = vi.fn();
    await using screen = await render(
      <PairingView httpBaseUrl={HTTP_BASE_URL} initialError={null} onSignedIn={onSignedIn} />,
    );

    await screen.getByRole("button", { name: "Sign in" }).click();

    await expect.element(screen.getByText("Enter the pairing token.")).toBeVisible();
    await expect.element(screen.getByLabelText("Pairing token")).toHaveFocus();
    expect(fetch).not.toHaveBeenCalled();
    expect(onSignedIn).not.toHaveBeenCalled();
  });

  it("shows the server's rejection and clears it when the token changes", async () => {
    using _fetch = stubGlobal(
      "fetch",
      vi.fn(async () => rejectedResponse()),
    );
    const onSignedIn = vi.fn();
    await using screen = await render(
      <PairingView httpBaseUrl={HTTP_BASE_URL} initialError={null} onSignedIn={onSignedIn} />,
    );
    const token = screen.getByLabelText("Pairing token");

    await token.fill("expired-token");
    await screen.getByRole("button", { name: "Sign in" }).click();

    const rejection = screen.getByText(
      "That pairing token is invalid or has expired. Ask for a new sign-in link.",
    );
    await expect.element(rejection).toBeVisible();
    await expect.element(token).toHaveAttribute("aria-invalid", "true");
    expect(onSignedIn).not.toHaveBeenCalled();

    await token.fill("expired-token-2");
    await expect.element(rejection).not.toBeInTheDocument();
  });

  it("exchanges a valid token for a session and signs in", async () => {
    const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      signedInResponse(),
    );
    using _fetch = stubGlobal("fetch", fetch);
    const signedIn = Promise.withResolvers<void>();
    await using screen = await render(
      <PairingView
        httpBaseUrl={HTTP_BASE_URL}
        initialError={null}
        onSignedIn={() => signedIn.resolve()}
      />,
    );

    await screen.getByLabelText("Pairing token").fill("  fresh-token  ");
    await screen.getByRole("button", { name: "Sign in" }).click();

    await signedIn.promise;
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(String(url)).toBe(`${HTTP_BASE_URL}/api/auth/bootstrap`);
    expect(init?.method).toBe("POST");
    expect(init?.credentials).toBe("include");
    expect(await new Response(init?.body).json()).toEqual({ credential: "fresh-token" });
  });

  it("shows why the link the page opened with failed", async () => {
    await using screen = await render(
      <PairingView
        httpBaseUrl={HTTP_BASE_URL}
        initialError="That pairing token is invalid or has expired. Ask for a new sign-in link."
        onSignedIn={vi.fn()}
      />,
    );

    await expect
      .element(
        screen.getByText(
          "That pairing token is invalid or has expired. Ask for a new sign-in link.",
        ),
      )
      .toBeVisible();
  });
});
