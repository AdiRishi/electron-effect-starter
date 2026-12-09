import {
  bootstrapAuthSession,
  createPairingLink,
  logoutAuthSession,
  revokeAuthSession,
  revokePairingLink,
} from "@starter/client-runtime/state/session";
import type { AuthSessionId } from "@starter/contracts";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import {
  type Backend,
  cookieAuth,
  retryWhileServerStarts,
  runBackend,
} from "../connection/backend.ts";

class PairingTokenRejectedError extends Schema.TaggedError<
  PairingTokenRejectedError,
  { readonly brand: unique symbol }
>()("PairingTokenRejectedError", {}) {
  override get message(): string {
    return "That pairing token is invalid or has expired. Ask for a new sign-in link.";
  }
}

/** Exchanges a one-time pairing token for a session cookie. */
export async function exchangePairingToken(httpBaseUrl: string, credential: string) {
  await runBackend(
    { httpBaseUrl, auth: cookieAuth, desktop: false },
    retryWhileServerStarts(bootstrapAuthSession(httpBaseUrl, { credential }), {
      retryOnTimeout: false,
    }).pipe(
      Effect.catchTags({
        EnvironmentAuthInvalidError: () => Effect.fail(new PairingTokenRejectedError()),
        EnvironmentHttpBadRequestError: () => Effect.fail(new PairingTokenRejectedError()),
      }),
    ),
  );
}

/** A session the server already revoked or expired counts as signed out. */
export async function signOut(backend: Backend) {
  await runBackend(
    backend,
    logoutAuthSession(backend.httpBaseUrl).pipe(
      Effect.catchTags({ EnvironmentAuthInvalidError: () => Effect.void }),
    ),
  );
}

/** The server's pairing URL format: the token rides in the fragment, which never reaches server logs. */
function pairingUrl(httpBaseUrl: string, credential: string): string {
  const url = new URL(httpBaseUrl);
  url.pathname = "/pair";
  url.search = "";
  url.hash = new URLSearchParams([["token", credential]]).toString();
  return url.toString();
}

export async function createSignInLink(backend: Backend) {
  const result = await runBackend(
    backend,
    createPairingLink(backend.httpBaseUrl, { label: "Browser sign-in link" }),
  );
  return {
    url: pairingUrl(backend.httpBaseUrl, Redacted.value(result.credential)),
    expiresAt: result.expiresAt,
  };
}

export async function revokeSession(backend: Backend, sessionId: AuthSessionId) {
  await runBackend(backend, revokeAuthSession(backend.httpBaseUrl, sessionId));
}

export async function revokeSignInLink(backend: Backend, id: string) {
  await runBackend(backend, revokePairingLink(backend.httpBaseUrl, id));
}
