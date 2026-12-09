# Auth

Every client signs in to the server, the desktop renderer included. The server issues its own sessions and checks a scope on every RPC call. Read this page before you add an RPC method, an HTTP endpoint, or a new kind of client.

## Scopes and roles

`AuthScope` in `packages/contracts/src/auth.ts` defines three scopes. `apps/server/src/auth/RpcAuthorization.ts` assigns one to every RPC method. The HTTP endpoints check theirs in `apps/server/src/auth/http.ts`.

| Scope         | Allows                                                                                                                      |
| ------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `app:read`    | `server.probe`, `subscribeServerConfig`, `notes.list`, `notes.subscribe`                                                    |
| `app:write`   | `notes.create`, `notes.update`, `notes.delete`                                                                              |
| `auth:manage` | `subscribeAuthAccess`, and the HTTP endpoints that create a pairing link, revoke a pairing link, and revoke another session |

A session has one of two roles, `owner` or `client`. A session that holds `auth:manage` is an owner. The role is a label for the UI. Only scopes grant access.

## Pairing links

A pairing link signs one client in, once. The credential is a 16-character code from an alphabet without look-alike characters. The server ignores case, spaces and hyphens in the code, so a person can type it in groups. The link puts the code in the URL fragment, `/pair#token=<code>`, so the code never reaches server logs or a `Referer` header.

A pairing link comes from one of three places:

| Source                                                                                | Scopes                                                      | Lifetime                                        |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------- |
| The server prints one at startup in browser mode.                                     | All scopes, so the session is an owner.                     | 5 minutes, or 24 hours on a development server. |
| An owner creates one on the **Settings** page or with `POST /api/auth/pairing-links`. | `app:read` and `app:write` unless the request names others. | 5 minutes.                                      |
| The `pair` command, run on the server's machine.                                      | `app:read` and `app:write` unless `--scope` names others.   | 5 minutes unless `--ttl` sets another.          |

A pairing link can only narrow access. To create one through HTTP, the caller needs `auth:manage` and must hold every scope the link grants. A link that grants `auth:manage` signs in an owner.

Exchanging a code is atomic. If two clients present the same code at once, one gets a session and the other gets `401`. A used, revoked or expired code also gets `401`.

## Sessions

`POST /api/auth/bootstrap` exchanges a credential for a session. The request chooses how the session travels:

- **`browser-session-cookie`**, the default. The server sets an `HttpOnly`, `SameSite=Lax` cookie. The cookie is `Secure` when the request came over HTTPS. Its name starts with `starter_session_` and ends with the port or a hash that identifies the server, so two servers on one host do not share a cookie (`resolveSessionCookieName` in `apps/server/src/auth/utils.ts`).
- **`bearer-session-token`**. The response body carries the token. The desktop renderer uses this method, because its custom-protocol origin cannot hold the server's cookie.

A session lasts 30 days. The token is signed with HMAC-SHA256 and a key in the state directory's `secrets/` folder. The server still reads the session's database row on every request. Revoking a session or narrowing its scopes therefore takes effect at once, for tokens already issued.

The server accepts a cookie only from its own origin, the desktop renderer's origin, the Vite origin in development, or an origin listed in `STARTER_DEV_ALLOWED_ORIGINS`. A browser that pairs again ends its old cookie session.

## WebSocket tickets

A client does not put its session token in the socket URL. It posts to `/api/auth/ws-ticket` with its cookie or bearer token and gets a signed ticket that lasts 5 minutes. It opens `/ws?wsTicket=<ticket>`. The server also accepts the cookie or bearer token on the upgrade request itself.

A ticket grants nothing beyond its session. The server reads the session's scopes at upgrade and checks the scope of every RPC call against them. A call without the scope fails with `EnvironmentAuthorizationError`.

When a session is revoked or expires, the server closes every socket that session opened.

## How the desktop app signs in

The desktop app needs no pairing link.

1. The main process generates a random bootstrap secret at launch and passes it to the server in the bootstrap envelope. See [architecture](./architecture.md#the-rotating-bootstrap-token).
2. `DesktopLocalEnvironmentAuth` (`apps/desktop/src/backend/DesktopLocalEnvironmentAuth.ts`) derives the current token from the secret. It posts the token to `/api/auth/bootstrap` with `sessionMethod: "bearer-session-token"`.
3. The server recognizes the token and issues an owner session with every scope. It revokes the bearer sessions that earlier desktop launches left, because a restarted app no longer holds their tokens.
4. The main process caches the session. It mints a new one 5 minutes before expiry, or when the renderer asks with `forceRefresh`.
5. The renderer reads the token through `window.desktopBridge.getLocalAuthToken()`. If the server rejects it, the connection runtime asks once for a fresh token.

## Revocation

| Action                 | Endpoint                              | Scope                                                                    |
| ---------------------- | ------------------------------------- | ------------------------------------------------------------------------ |
| Sign out               | `POST /api/auth/logout`               | Any session. It revokes the caller's own session and clears the cookie.  |
| Revoke another session | `POST /api/auth/sessions/revoke`      | `auth:manage`. A request that names the caller's own session gets `400`. |
| Revoke a pairing link  | `POST /api/auth/pairing-links/revoke` | `auth:manage`                                                            |

`subscribeAuthAccess` streams the unspent pairing links and the active sessions, with whether each session is connected. The **Settings** page shows this list to owners. Listings never include a pairing code. Only the response that creates a link returns its code.

The stream shows changes made by the running server. A link that the `pair` command creates from another process appears after the page subscribes again.

## HTTP endpoints

`EnvironmentHttpApi` in `packages/contracts/src/environmentHttp.ts` declares the HTTP API. The paths are in `AUTH_HTTP_PATHS` and `ENVIRONMENT_DESCRIPTOR_PATH`.

| Method and path                              | Auth                                        | Purpose                                                                   |
| -------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------- |
| `GET /.well-known/starter/environment`       | None                                        | The environment id, label, platform, server version and protocol version. |
| `POST /api/auth/bootstrap`                   | A pairing code or desktop token in the body | Exchange it for a session.                                                |
| `GET /api/auth/session`                      | Optional                                    | Whether the caller is signed in, with its role, scopes and expiry.        |
| `POST /api/auth/ws-ticket`                   | Session                                     | Mint a WebSocket ticket.                                                  |
| `POST /api/auth/logout`                      | Session                                     | Revoke the caller's session.                                              |
| `POST /api/auth/sessions/revoke`             | `auth:manage`                               | Revoke another session.                                                   |
| `POST /api/auth/pairing-links`               | `auth:manage`                               | Create a pairing link.                                                    |
| `POST /api/auth/pairing-links/revoke`        | `auth:manage`                               | Revoke a pairing link.                                                    |
| `GET /.well-known/starter/desktop-readiness` | None                                        | Answer the desktop app's readiness challenge.                             |
| `GET /ws`                                    | Ticket, cookie or bearer token              | The WebSocket RPC endpoint.                                               |

Errors use the tagged errors in `packages/contracts/src/environmentHttp.ts`. A missing or rejected credential is `401` with `code: "auth_invalid"`. A missing scope is `403` with `code: "insufficient_scope"` and the scope it needs. Responses that carry a credential set `cache-control: no-store`.

## Rules for new code

- Assign a scope to every new RPC method in `RPC_REQUIRED_SCOPES`. The map's type requires an entry for every method, so a method without one fails the typecheck.
- Check the scope in every new HTTP handler with `requireEnvironmentScope`. HTTP endpoints have no middleware that does it for you.
- A new scope goes in `AuthScope`. Decide whether `DEFAULT_CLIENT_SCOPES` in `apps/server/src/auth/EnvironmentAuth.ts` includes it.
- Return a credential only from the response that creates it, with `Redacted` in the contract.
