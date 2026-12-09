# Connection runtime

`packages/client-runtime` owns the connection from a client to its server. The desktop renderer and a browser tab use the same code. The platform supplies network status, wakeup events and credentials, and React reads the result through atoms. Feature code never retries a connection itself.

## Parts

| Part                    | File                                                   | Job                                                                                                                                  |
| ----------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `EnvironmentSupervisor` | `packages/client-runtime/src/connection/supervisor.ts` | The only owner of retries. It runs connection attempts, backs off, probes a live session, and publishes `SupervisorConnectionState`. |
| `ConnectionDriver`      | `packages/client-runtime/src/connection/driver.ts`     | Runs one attempt: prepare, open, synchronize.                                                                                        |
| `ConnectionResolver`    | `packages/client-runtime/src/connection/resolver.ts`   | Checks the server and mints a WebSocket ticket.                                                                                      |
| `RpcSession`            | `packages/client-runtime/src/rpc/session.ts`           | One WebSocket and its RPC client, with idle pings.                                                                                   |
| `EnvironmentRpcClient`  | `packages/client-runtime/src/rpc/client.ts`            | Sends requests on the live session and keeps subscriptions across sessions.                                                          |
| Atoms                   | `packages/client-runtime/src/state/`                   | State that React reads, such as `createNotesAtoms` and `createAuthAccessAtom`.                                                       |

`apps/web/src/connection/runtime.ts` builds all of them for the one server the window talks to.

## One connection attempt

The resolver and the session open are single attempts. Only the supervisor retries. An attempt reports three stages:

1. **`preparing`.** The resolver fetches the public descriptor at `/.well-known/starter/environment` without credentials. It checks that the environment id matches and that the server speaks `STARTER_PROTOCOL_VERSION`. Then it asks `PrimaryEnvironmentAuth` for a bearer token and posts to `/api/auth/ws-ticket` for a ticket. A browser has no bearer token and sends its session cookie. If the server rejects a bearer token, the resolver asks for a fresh token once and tries again.
2. **`opening`.** The session opens `/ws?wsTicket=<ticket>&protocolVersion=1`. The ticket lasts 5 minutes and is never logged.
3. **`synchronizing`.** The session waits for the first event of `subscribeServerConfig` and checks the environment id again. Only then is the connection live.

## Phases the UI shows

`SupervisorConnectionState.phase` has five values. `ConnectionStatusBadge` (`apps/web/src/components/ConnectionStatusBadge.tsx`) shows them as follows:

| Phase        | Meaning                                                                                  | Badge                                                |
| ------------ | ---------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `available`  | The client does not want a connection.                                                   | Connecting, or Reconnecting after the first session. |
| `connecting` | An attempt runs. `stage` says which step.                                                | Connecting, or Reconnecting after the first session. |
| `connected`  | A session is live.                                                                       | Connected                                            |
| `backoff`    | The last attempt failed with a transient error. `retryAt` says when the next one starts. | Reconnecting, with a retry button.                   |
| `blocked`    | The last attempt failed with an error that a retry cannot fix.                           | Blocked, with an action.                             |

`generation` counts live sessions, so the badge tells a first connection from a reconnection.

The failure decides the phase:

- `ConnectionTransientError` (`network`, `timeout`, `transport`, `endpoint-unavailable`, `remote-unavailable`) leads to `backoff`.
- `ConnectionBlockedError` (`authentication`, `configuration`, `permission`, `unsupported`) leads to `blocked`. The supervisor waits for a signal, such as a retry or the window becoming visible, before it tries again.

In `blocked`, the desktop app offers a retry, because it renews its own session. A browser offers **Sign in again** for `authentication` and **Reload** for `unsupported`.

## Backoff

- The first loss of a live session retries after 125 to 250 ms.
- Later failures wait a random time between half and all of `min(300 s, 1 s × 2^(n+1))`, where `n` counts earlier failures.
- A session that stayed up 30 s resets the count.
- The window becoming visible and a change of network type reset the count and end the wait.
- An explicit retry, `supervisor.retryNow`, starts a new attempt at once.

The browser reports wakeups from `visibilitychange` and `navigator.connection` (`apps/web/src/connection/platform.ts`).

## Health of a live session

- The session sends a ping after 5 s without an inbound frame. It drops the socket after 15 s without a frame.
- A retry, a wakeup, a network change, or a request with no frame after it makes the supervisor probe the session with `server.probe`. A healthy socket stays. Only a failed probe replaces it.
- The server runs beside the client, so the supervisor never treats an `offline` report as a reason to stop. The report only probes the session.

## Commands and subscriptions

A command is one RPC request, made with `createRpcCommand` in `packages/client-runtime/src/state/runtime.ts`.

- While no session is live, a command fails at once with `EnvironmentRpcUnavailableError`.
- A command is never queued and never replayed on the next session. It runs at most once.
- If the session closes before the reply, the command fails with `RpcClientError`. The server may or may not have applied it. The UI must show the failure and let the person act.

A subscription made with `EnvironmentRpcClient.subscribe` follows every session. It never ends and never fails.

- A new session starts a new subscription at once.
- A transport failure or an unreadable chunk on a live session resubscribes after 1 s, then doubles the wait up to 30 s.
- Any other failure is logged, and the subscription waits for the next session.

## Notes: snapshot, change stream and write replies

The notes feature shows how to keep a list consistent with the server.

### Server

`NotesService` (`apps/server/src/notes/NotesService.ts`) holds a revision counter in memory. Each write commits to SQLite, then publishes one change event with the next revision. One lock covers both steps, so events go out in commit order. `notes.subscribe` subscribes and reads the list under the same lock, then sends a `snapshot` event with the current revision, followed by every later change. Each write's reply is the change event it published.

The counter starts at 0 when the server starts. Revisions from an earlier server process mean nothing to a new one.

### Client

`packages/client-runtime/src/state/notes.ts` keeps two pieces of state:

- **The feed.** It folds the stream with `followNotesStream`. A snapshot replaces the notes and the revision. A change at or below the current revision is dropped, because the feed already holds it.
- **The replies.** When a write's reply arrives, `recordNotesReply` keeps it if its revision is above the feed's revision. `notesAtom` shows the feed's notes with these replies applied on top. A reply drops out once the feed reaches its revision. All replies drop when a new snapshot arrives, because the snapshot holds every committed write and may count from 0 again.

A write therefore shows in the list as soon as its command resolves, and the stream cannot later replace it with an older version.

## Invariants

Each of these is easy to break by accident.

1. The supervisor is the only code that retries a connection. Do not add a retry loop around a request, a socket, or a resolver call.
2. A command runs at most once. Never queue a write for the next session or retry it automatically.
3. An open socket is not a live connection. A session is live only after the first server config event, and the environment id must match.
4. Never send the WebSocket ticket, a bearer token, or a socket URL to a log. Use `safeErrorLogAttributes` from `packages/client-runtime/src/errors/safeLog.ts`.
5. Probe a session before you replace it. A wakeup, a retry or an `offline` report must not tear down a socket that still answers.
6. A stream event and a write reply must carry the same revision for the same change. The server publishes the event and returns it as the reply.
7. The server publishes a change only after the write commits, and under the lock that orders writes. A subscriber's snapshot and its first change must come from the same lock.
8. A snapshot replaces all client state and resets the revision. Compare revisions only within one snapshot.
9. A subscription must not fail for good. It waits for the next session instead, so a mounted screen syncs again.

## Add a stream for your own feature

Follow the notes feature. Give the stream a `snapshot` event and change events with a revision. Return the change event from each write. Fold the stream on the client with a function like `followNotesStream`, and keep write replies until the stream catches up. See [development](./development.md#add-an-rpc-method) for the steps.
