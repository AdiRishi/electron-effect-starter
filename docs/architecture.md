# Architecture

The starter runs one server per state directory. Every user interface talks to that server over HTTP and WebSocket RPC. The desktop app is a shell that starts the server, signs itself in, and shows the same React build a browser would load.

## Processes

| Process               | Code                          | Role                                                                                |
| --------------------- | ----------------------------- | ----------------------------------------------------------------------------------- |
| Electron main process | `apps/desktop/src/main.ts`    | Starts and supervises the server, owns windows, menus and updates, and answers IPC. |
| Preload script        | `apps/desktop/src/preload.ts` | Runs in the sandboxed renderer and exposes `window.desktopBridge`.                  |
| Renderer              | `apps/web`                    | The React app. The desktop window and a browser tab load the same build.            |
| Server                | `apps/server/src/bin.ts`      | The Effect HTTP and WebSocket server. It owns the database and all app state.       |

```mermaid
flowchart LR
  main["Electron main process"] -->|"spawn, bootstrap envelope on fd 3"| server["Server child process"]
  server -->|"serverReady line on fd 4"| main
  main -->|"POST /api/auth/bootstrap"| server
  renderer["Renderer"] -->|"window.desktopBridge"| preload["Preload"]
  preload -->|"ipcRenderer.invoke"| main
  renderer -->|"HTTP and WebSocket RPC"| server
  browser["Browser tab"] -->|"HTTP and WebSocket RPC"| server
  server --> db[("state.sqlite")]
```

### Desktop mode

1. The main process takes the single-instance lock and resolves the state directory.
2. It checks that no other server owns the state directory. If one does, it shows an error and quits.
3. It picks a port. A packaged app scans upward from 3773 for a port that is free on `127.0.0.1`, `0.0.0.0` and `::`. In development, `STARTER_PORT` is required.
4. It runs its own Electron binary as Node (`ELECTRON_RUN_AS_NODE=1`) on the server entry, with `--bootstrap-fd 3`. It writes the bootstrap envelope to file descriptor 3 and reads readiness from file descriptor 4.
5. The server writes `{"type":"serverReady"}` on descriptor 4 once it serves requests. The main process then counts it as ready.

A packaged app opens its window at once. The renderer asks for the server URL over IPC, and that call waits for readiness. In development the first window waits for readiness instead.

`DesktopBackendManager` (`apps/desktop/src/backend/DesktopBackendManager.ts`) keeps the server running. If the server exits, the manager restarts it after a delay that starts at 500 ms and doubles up to 10 s. A server that becomes ready resets the delay. It waits up to 3 minutes for readiness, and longer while the server reports database migration progress. On quit it sends `SIGTERM`, then `SIGKILL` after 5 s.

When the server fails to start three times in a row, or starts and does not become ready in time, the main process opens the startup recovery window (`apps/desktop/src/app/DesktopStartupRecovery.ts`). The window shows the reason and the end of the server's output. It offers to install an available update, to open the release page of the last version that started on this machine, to copy the details, or to quit. The manager keeps restarting the server in the meantime, and the window closes when the server becomes ready and the main window is visible. A server that fails after it has once become ready, while the main window is visible, does not open the recovery window. The renderer shows its reconnecting state instead.

The server also watches its launcher. If its parent process changes, the server stops, so an orphaned server cannot keep the state directory lock (`apps/server/src/launcherWatch.ts`). Windows does not run this check.

### Browser mode

`pnpm dev` starts the server and Vite. The server prints a one-time pairing URL. In development the browser loads the app from Vite, and Vite proxies `/api`, `/.well-known` and `/ws` to the server, so the app uses one origin (`DEV_PROXIED_PATH_PREFIXES` in `packages/shared/src/devProxy.ts`). In production the server serves the web build itself.

`pnpm start` runs a built server. The `serve` subcommand runs it without opening a browser and prints its address and a pairing URL. The `pair` subcommand prints a new pairing link for a server that is already running. See [development](./development.md).

## What crosses each boundary

### Renderer to main process: the IPC bridge

The renderer has no Node access. Its window runs with `contextIsolation`, `sandbox` and no `nodeIntegration` (`apps/desktop/src/window/DesktopWindow.ts`). The main process serves the renderer from a custom protocol, `electron-effect-starter://app`, with a strict Content Security Policy (`apps/desktop/src/electron/ElectronProtocol.ts`).

The preload exposes the `DesktopBridge` interface from `packages/contracts/src/ipc.ts` and nothing else. The bridge reads the app info, the local server URL and a session token, opens external links, reads and sets the theme, drives updates, and receives menu actions.

Every IPC method is declared with `makeIpcMethod` in `apps/desktop/src/ipc/methods/`. The main process decodes the payload with the method's schema before the handler runs, and encodes the result with the result schema. `DesktopIpc` rejects a call from any frame other than the main window's main frame.

### Main process to server: the bootstrap envelope

The envelope is one JSON line, `DesktopBackendBootstrap` in `packages/contracts/src/desktopBootstrap.ts`. It carries the port, host, state directory, control descriptor number, the dev URL in development, and `desktopBootstrapSecret`. The secret derives the rotating bootstrap tokens the desktop app signs in with.

The server writes `{"type":"serverReady"}` to the control descriptor once it is listening. Only the process this launch spawned holds that pipe, so another listener on the same port cannot pass for the server.

The secret never appears in arguments or environment variables. The main process clears `STARTER_PORT`, `STARTER_MODE`, `STARTER_NO_BROWSER` and `STARTER_HOST` from the child's environment, so the envelope is the only source of those settings.

### The rotating bootstrap token

The main process does not hold a session in advance. It derives a token from the bootstrap secret and the current 12-hour window: an HMAC-SHA256 of `starter-desktop-bootstrap:<window>` (`packages/shared/src/desktopBootstrapToken.ts`). The server accepts the previous, current and next window. It exchanges the token for an owner session with every scope. See [auth](./auth.md).

### Clients to server: HTTP for auth, WebSocket RPC for the rest

HTTP carries the environment descriptor and the auth endpoints. Everything else goes over one WebSocket at `/ws`, as Effect RPC methods declared in `packages/contracts/src/rpc.ts`. The socket URL carries a protocol version. A server that speaks another version answers `426`, and the client shows that it must be updated. See [connection runtime](./connection-runtime.md).

## Where state lives

The server keeps everything in one state directory:

| Path                  | Contents                                                                                         |
| --------------------- | ------------------------------------------------------------------------------------------------ |
| `state.sqlite`        | The SQLite database, in WAL mode.                                                                |
| `server-owner.sqlite` | The ownership lock. It never holds data.                                                         |
| `server-runtime.json` | The running server's pid, host, port and origin. The `pair` command and the desktop app read it. |
| `environment-id`      | The server's stable environment id.                                                              |
| `secrets/`            | The session signing key.                                                                         |
| `logs/`               | Server logs and trace files. See [observability](./observability.md).                            |

The desktop app also writes `desktop-settings.json`, `desktop-last-started-version` and its own logs in the same directory.

The state directory is `<base>/userdata`. The base directory comes from `--base-dir`, then `STARTER_HOME`, then `~/.electron-effect-starter`. A development server without an explicit base uses `<base>/dev`, so it never opens the installed app's database. A git worktree uses its own `.data` directory, as [development](./development.md) explains.

### One owner per state directory

A server takes an exclusive SQLite transaction on `server-owner.sqlite` before it opens the database (`apps/server/src/serverOwnership.ts`). The operating system releases the lock when the process exits, even on `SIGKILL`. A second server on the same directory exits with code 78 (`SERVER_EXIT_CODE_STATE_DIR_OWNED`), and the desktop app does not restart a server that exited with that code. Do not delete the lock file while a server runs.

### SQLite and migrations

The server opens the database through `@starter/shared/nodeSqliteClient`, which runs `node:sqlite` in worker threads for reads and writes (`apps/server/src/persistence/Sqlite.ts`). Migrations run at startup, one transaction per migration. Until the server serves requests, it answers every HTTP request with `503`, and the body reports migration progress. `001_init.ts` creates the auth tables, and `002_notes.ts` creates the sample notes table. See [development](./development.md#add-a-migration).
