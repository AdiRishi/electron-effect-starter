import { fetchAuthSessionState } from "@starter/client-runtime/state/session";

import { type Backend, cookieAuth, desktopAuth, runBackend } from "../connection/backend.ts";
import { type ClientEnvironment, connectClient } from "../connection/runtime.ts";
import { errorMessage } from "../errorMessage.ts";
import { exchangePairingToken } from "./http.ts";

export type AppSession =
  | { readonly status: "signed-in"; readonly client: ClientEnvironment }
  | {
      readonly status: "signed-out";
      readonly httpBaseUrl: string;
      readonly error: string | null;
    };

/**
 * Reads a pairing token from `?token=` or the server's `#token=` link and
 * removes it from the address bar, so a reload or a copied URL never replays it.
 */
function takePairingToken(): string | null {
  const url = new URL(window.location.href);
  const fromHash = new URLSearchParams(url.hash.slice(1));
  const token = url.searchParams.get("token") ?? fromHash.get("token");
  if (token === null) return null;
  url.searchParams.delete("token");
  fromHash.delete("token");
  url.hash = fromHash.toString();
  window.history.replaceState(window.history.state, "", url);
  return token.trim() === "" ? null : token;
}

export async function resolveAppSession(): Promise<AppSession> {
  const bridge = window.desktopBridge;
  if (bridge !== undefined) {
    const backend: Backend = {
      httpBaseUrl: await bridge.getLocalServerUrl(),
      auth: desktopAuth(bridge),
      desktop: true,
    };
    return { status: "signed-in", client: await connectClient(backend) };
  }

  const backend: Backend = {
    httpBaseUrl: window.location.origin,
    auth: cookieAuth,
    desktop: false,
  };
  const token = takePairingToken();
  const exchangeError =
    token === null
      ? null
      : await exchangePairingToken(backend.httpBaseUrl, token).then(
          () => null,
          (error: unknown) => errorMessage(error),
        );
  // A stale link opened in a browser that is already signed in still lands in the app.
  const session = await runBackend(backend, fetchAuthSessionState(backend.httpBaseUrl));
  if (!session.authenticated) {
    return { status: "signed-out", httpBaseUrl: backend.httpBaseUrl, error: exchangeError };
  }
  return { status: "signed-in", client: await connectClient(backend) };
}
