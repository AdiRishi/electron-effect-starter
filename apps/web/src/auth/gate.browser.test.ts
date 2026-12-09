import { describe, expect, it, onTestFinished } from "vitest";

import { FakeDesktopBridge } from "../../test/desktopBridge.ts";
import { stubGlobal } from "../../test/render.tsx";
import { resolveAppSession } from "./gate.ts";

const AUTH_DESCRIPTOR = {
  policy: "loopback-browser",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["browser-session-cookie", "bearer-session-token"],
  sessionCookieName: "starter_session",
};

const ENVIRONMENT_DESCRIPTOR = {
  environmentId: "environment-1",
  label: "Studio Mac",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.1.0",
  protocolVersion: 1,
};

const SIGNED_IN = {
  authenticated: true,
  auth: AUTH_DESCRIPTOR,
  sessionId: "session-browser-1",
  role: "client",
  scopes: ["app:read", "app:write"],
  sessionMethod: "browser-session-cookie",
  expiresAt: "2026-04-01T00:00:00.000Z",
};

const SIGNED_OUT = { authenticated: false, auth: AUTH_DESCRIPTOR };

const TOKEN_REJECTED = {
  _tag: "EnvironmentAuthInvalidError",
  code: "auth_invalid",
  reason: "invalid_credential",
  traceId: "trace-1",
};

type Reply = readonly [status: number, body: unknown];

/**
 * The server's auth and descriptor endpoints. `session` answers each session read in turn
 * and repeats its last reply; a bootstrap request signs the browser in unless it is rejected.
 */
class FakeServer {
  readonly bootstrapCredentials: Array<string> = [];
  readonly sessionAuthorization: Array<string | null> = [];
  private signedIn: boolean;
  private sessionReads = 0;

  constructor(
    private readonly options: {
      readonly signedIn?: boolean;
      readonly rejectBootstrap?: boolean;
      readonly sessionReplies?: ReadonlyArray<Reply>;
    } = {},
  ) {
    this.signedIn = options.signedIn ?? false;
    const restore = stubGlobal("fetch", this.fetch);
    onTestFinished(() => restore[Symbol.dispose]());
  }

  private fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const { pathname } = new URL(String(input));
    const [status, body] = await this.reply(pathname, init);
    return body === null ? new Response(null, { status }) : Response.json(body, { status });
  };

  private async reply(pathname: string, init: RequestInit | undefined): Promise<Reply> {
    switch (pathname) {
      case "/api/auth/bootstrap": {
        const { credential } = await new Response(init?.body).json();
        this.bootstrapCredentials.push(credential);
        if (this.options.rejectBootstrap) return [401, TOKEN_REJECTED];
        this.signedIn = true;
        return [200, SIGNED_IN];
      }
      case "/api/auth/session": {
        this.sessionAuthorization.push(new Headers(init?.headers).get("authorization"));
        const replies = this.options.sessionReplies;
        if (replies !== undefined) {
          const reply = replies[Math.min(this.sessionReads, replies.length - 1)];
          this.sessionReads += 1;
          if (reply !== undefined) return reply;
        }
        return [200, this.signedIn ? SIGNED_IN : SIGNED_OUT];
      }
      case "/.well-known/starter/environment":
        return [200, ENVIRONMENT_DESCRIPTOR];
      default:
        return [404, null];
    }
  }
}

const serve = (options?: ConstructorParameters<typeof FakeServer>[0]) => new FakeServer(options);

/** Opens the page at its current path with the given query and fragment. */
function openPageWith(search: string, hash = "") {
  const original = window.location.href;
  const url = new URL(original);
  for (const [key, value] of new URLSearchParams(search)) url.searchParams.set(key, value);
  url.hash = hash;
  window.history.replaceState(window.history.state, "", url);
  onTestFinished(() => window.history.replaceState(window.history.state, "", original));
}

const currentUrl = () => new URL(window.location.href);

describe("resolveAppSession in a browser", () => {
  it("signs in with a ?token= link and removes the token from the address bar", async () => {
    openPageWith("token=fresh-token&keep=1");
    const server = serve();

    const session = await resolveAppSession();

    expect(session).toMatchObject({ status: "signed-in", scopes: ["app:read", "app:write"] });
    expect(server.bootstrapCredentials).toEqual(["fresh-token"]);
    expect(currentUrl().searchParams.has("token")).toBe(false);
    expect(currentUrl().searchParams.get("keep")).toBe("1");
  });

  it("signs in with the server's #token= link and removes the fragment", async () => {
    openPageWith("", "#token=fresh-token");
    const server = serve();

    const session = await resolveAppSession();

    expect(session.status).toBe("signed-in");
    expect(server.bootstrapCredentials).toEqual(["fresh-token"]);
    expect(currentUrl().hash).toBe("");
  });

  it("ignores a blank token and shows sign-in without an error", async () => {
    openPageWith("token=%20%20");
    const server = serve();

    const session = await resolveAppSession();

    expect(session).toMatchObject({ status: "signed-out", error: null });
    expect(server.bootstrapCredentials).toEqual([]);
    expect(currentUrl().searchParams.has("token")).toBe(false);
  });

  it("shows why a rejected link failed", async () => {
    openPageWith("token=used-token");
    serve({ rejectBootstrap: true });

    const session = await resolveAppSession();

    expect(session).toMatchObject({
      status: "signed-out",
      error: "That pairing token is invalid or has expired. Ask for a new sign-in link.",
    });
  });

  it("lets a stale link into a browser that is already signed in", async () => {
    openPageWith("token=used-token");
    serve({ signedIn: true, rejectBootstrap: true });

    const session = await resolveAppSession();

    expect(session).toMatchObject({ status: "signed-in", role: "client" });
  });

  it("waits for a server that answers 503 while it starts", async () => {
    serve({
      sessionReplies: [
        [503, null],
        [200, SIGNED_IN],
      ],
    });

    const session = await resolveAppSession();

    expect(session.status).toBe("signed-in");
  });

  it("fails when the server rejects the request outright", async () => {
    serve({ sessionReplies: [[500, null]] });

    await expect(resolveAppSession()).rejects.toThrow("returned status 500");
  });
});

describe("resolveAppSession in the desktop app", () => {
  it("signs in with the main process's bearer session and ignores URL tokens", async () => {
    openPageWith("token=browser-only");
    using _bridge = new FakeDesktopBridge({
      getLocalServerUrl: async () => "http://127.0.0.1:3773",
      getLocalAuthToken: async () => ({
        sessionToken: "desktop-session-token",
        expiresAt: "2026-04-01T00:00:00.000Z",
      }),
    });
    const server = serve({
      sessionReplies: [
        [200, { ...SIGNED_IN, role: "owner", scopes: ["app:read", "app:write", "auth:manage"] }],
      ],
    });

    const session = await resolveAppSession();

    expect(session).toMatchObject({
      status: "signed-in",
      role: "owner",
      scopes: ["app:read", "app:write", "auth:manage"],
    });
    expect(server.sessionAuthorization).toEqual(["Bearer desktop-session-token"]);
    expect(server.bootstrapCredentials).toEqual([]);
    expect(currentUrl().searchParams.get("token")).toBe("browser-only");
  });

  it("forces a fresh desktop bearer session when the cached token was revoked", async () => {
    const refreshFlags: Array<boolean> = [];
    let cachedToken = "revoked-desktop-token";
    using _bridge = new FakeDesktopBridge({
      getLocalServerUrl: async () => "http://127.0.0.1:3773",
      getLocalAuthToken: async (options) => {
        const forceRefresh = options?.forceRefresh === true;
        refreshFlags.push(forceRefresh);
        if (forceRefresh) cachedToken = "fresh-desktop-token";
        return {
          sessionToken: cachedToken,
          expiresAt: "2026-04-01T00:00:00.000Z",
        };
      },
    });
    const server = serve({
      sessionReplies: [
        [200, SIGNED_OUT],
        [200, { ...SIGNED_IN, role: "owner", scopes: ["app:read", "app:write", "auth:manage"] }],
      ],
    });

    const session = await resolveAppSession();

    expect(session.status).toBe("signed-in");
    expect(refreshFlags).toEqual([false, true, false]);
    expect(server.sessionAuthorization).toEqual([
      "Bearer revoked-desktop-token",
      "Bearer fresh-desktop-token",
    ]);
  });
});
