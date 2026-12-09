import { fetchEnvironmentDescriptor } from "@starter/client-runtime/environment";
import { fetchAuthSessionState } from "@starter/client-runtime/state/session";
import type { AuthScope, AuthSessionRole } from "@starter/contracts";
import * as Effect from "effect/Effect";

import {
  type Backend,
  cookieAuth,
  desktopAuth,
  retryWhileServerStarts,
  runBackend,
} from "../connection/backend.ts";
import { type ClientEnvironment, createClientEnvironment } from "../connection/runtime.ts";
import { errorMessage } from "../errorMessage.ts";
import { exchangePairingToken } from "./http.ts";

export type AppSession =
  | {
      readonly status: "signed-in";
      readonly client: ClientEnvironment;
      readonly role: AuthSessionRole;
      readonly scopes: ReadonlyArray<AuthScope>;
    }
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

async function resolveBackend(): Promise<Backend> {
  const bridge = window.desktopBridge;
  if (bridge === undefined) {
    return { httpBaseUrl: window.location.origin, auth: cookieAuth, desktop: false };
  }
  return {
    httpBaseUrl: await bridge.getLocalServerUrl(),
    auth: desktopAuth(bridge),
    desktop: true,
  };
}

export async function resolveAppSession(): Promise<AppSession> {
  const backend = await resolveBackend();
  const { httpBaseUrl } = backend;
  const token = backend.desktop ? null : takePairingToken();
  const exchangeError =
    token === null
      ? null
      : await exchangePairingToken(httpBaseUrl, token).then(
          () => null,
          (error: unknown) => errorMessage(error),
        );
  return runBackend(
    backend,
    Effect.gen(function* () {
      // A stale link opened in a browser that is already signed in still lands in the app.
      let session = yield* retryWhileServerStarts(fetchAuthSessionState(httpBaseUrl));
      if (!session.authenticated && backend.desktop) {
        // The cached desktop bearer session may have been revoked from another window; mint a fresh one.
        yield* backend.auth.refreshBearerToken;
        session = yield* retryWhileServerStarts(fetchAuthSessionState(httpBaseUrl));
      }
      if (!session.authenticated) {
        return { status: "signed-out", httpBaseUrl, error: exchangeError } as const;
      }
      const descriptor = yield* retryWhileServerStarts(fetchEnvironmentDescriptor({ httpBaseUrl }));
      return {
        status: "signed-in",
        client: createClientEnvironment(backend, descriptor),
        role: session.role ?? "client",
        scopes: session.scopes ?? [],
      } as const;
    }),
  );
}
