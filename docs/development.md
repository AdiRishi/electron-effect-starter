# Development

This page covers running the app, where development state goes, and the steps to add an RPC method or a migration. You need Node.js 24.10 or later and pnpm. The [README](../README.md#get-started) has the first-time setup.

## Run the app

| Command            | Starts                                                |
| ------------------ | ----------------------------------------------------- |
| `pnpm dev`         | The server and Vite. Opens a browser on the app.      |
| `pnpm dev:desktop` | Vite and Electron. Electron starts the server itself. |
| `pnpm dev:server`  | Only the server.                                      |
| `pnpm dev:web`     | Only Vite.                                            |

`scripts/dev-runner.ts` runs every mode. It accepts these flags after the mode, such as `pnpm dev --no-browser`:

| Flag               | Effect                                                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `--no-browser`     | Do not open a browser.                                                                                                                |
| `--home-dir <dir>` | Use this base directory for server state.                                                                                             |
| `--host <host>`    | The interface the server binds. With `pnpm dev`, it must be loopback or a wildcard, because Vite proxies to the server over loopback. |
| `--port <port>`    | The server port.                                                                                                                      |
| `--dry-run`        | Print the mode, ports and base directory, then exit.                                                                                  |

The server restarts when a file in `apps/server`, `packages/contracts` or `packages/shared` changes. In desktop mode, Electron restarts when its bundle changes.

### Sign in to a browser

The server prints a one-time pairing URL when it starts:

```text
apps/server dev: [15:32:36.336] INFO (#33): Authentication required. Open the app using the pairing URL.
apps/server dev:   pairingUrl: http://127.0.0.1:7588/pair#token=4QFLG95VZYXEAEGS
```

Open that URL, or paste its token on the sign-in page. The browser that opens on its own goes to the bare origin, because another user on the machine could read the URL from the process list. A development server's startup link lasts 24 hours. See [auth](./auth.md#pairing-links).

To get another link while the server runs, use the `pair` command with the server's base directory. In a git worktree:

```bash
node apps/server/src/bin.ts pair --base-dir .data
```

Add `--scope app:read` for a narrower link, `--label <name>` to name it, and `--ttl "10 minutes"` for another lifetime. Outside a worktree, pass `--dev-url` with the Vite URL instead of `--base-dir`, so the command reads the development state directory.

## Ports and the state directory

The server port is 13773 plus an offset. The Vite port is 5733 plus the same offset. The runner picks the offset in this order:

1. `STARTER_PORT_OFFSET`, if set.
2. `STARTER_DEV_INSTANCE`. A number is the offset. Any other value is hashed to an offset from 1 to 3000.
3. In a linked git worktree, a hash of the worktree path.
4. Otherwise 0.

If either port is taken on `127.0.0.1` or `::1`, the runner moves the offset up until both are free. It also skips Vite ports that browsers refuse to connect to. Read the ports it chose from its first line:

```text
[dev-runner] mode=dev source=worktree /path/to/worktree serverPort=15628 webPort=7588 home=/path/to/worktree/.data
```

The state directory depends on where you run:

| Where                                     | Base directory               | State directory                  |
| ----------------------------------------- | ---------------------------- | -------------------------------- |
| A linked git worktree                     | `<worktree>/.data`           | `<worktree>/.data/userdata`      |
| The main checkout                         | `~/.electron-effect-starter` | `~/.electron-effect-starter/dev` |
| With `--home-dir <dir>` or `STARTER_HOME` | `<dir>`                      | `<dir>/userdata`                 |

`.data/` is in `.gitignore`. A worktree's `.data` outranks an ambient `STARTER_HOME`, so an agent in a worktree cannot open another checkout's database by accident. `--home-dir ~/.electron-effect-starter` still uses the `dev` folder, so a development server never opens the installed app's `userdata`.

Each worktree therefore gets its own ports and its own database, and several can run at once.

## Inspect the desktop renderer

Set `STARTER_DESKTOP_REMOTE_DEBUGGING_PORT` to start Electron with a Chrome DevTools Protocol port:

```bash
STARTER_DESKTOP_REMOTE_DEBUGGING_PORT=9222 pnpm dev:desktop
```

`http://127.0.0.1:9222/json/list` then lists the window. Its URL is `electron-effect-starter-dev://app/`. Connect Chrome DevTools, Playwright or `agent-browser` to that port. The variable works only in `pnpm dev:desktop`.

## Add an RPC method

The notes feature is the worked example. Each step names the file that holds the notes version.

1. **Contract.** Define the payload, success and error schemas in a domain file such as `packages/contracts/src/notes.ts`. Add the method name to `WS_METHODS` in `packages/contracts/src/rpc.ts`. Declare it with `Rpc.make`, include `EnvironmentAuthorizationError` in its errors, and add it to `WsRpcGroup`. Add `stream: true` for a subscription.
2. **Scope.** Add the method to `RPC_REQUIRED_SCOPES` in `apps/server/src/auth/RpcAuthorization.ts`. The typecheck fails until you do. See [auth](./auth.md#scopes-and-roles).
3. **Service.** Add the method to the service that owns the domain, such as `apps/server/src/notes/NotesService.ts`, and its storage to the repository, such as `apps/server/src/persistence/Notes.ts`. A new service joins `layerDomain` in `apps/server/src/server.ts`, and a new repository joins `layerRepositories`. See [Effect services](./effect-services.md).
4. **Handler.** Add the handler to `makeHandlers` in `apps/server/src/ws.ts`. It calls the service method and maps storage errors with `storageDefects`. `WsRpcGroup.toLayer` fails the typecheck while a method has no handler.
5. **Test fixture.** Add the method to `unansweredHandlers` in `packages/client-runtime/src/testing/fixtures.ts`. Its type requires every method.
6. **Client state.** For a write, wrap the method with `createRpcCommand` from `packages/client-runtime/src/state/runtime.ts`. For a stream, read it with `EnvironmentRpcClient.subscribe`. `createNotesAtoms` in `packages/client-runtime/src/state/notes.ts` does both. A new state module needs a `./state/<name>` entry in `exports` in `packages/client-runtime/package.json`, because the package has no root export.
7. **Wire it to the window.** Add the atoms to `createClientEnvironment` in `apps/web/src/connection/runtime.ts`.
8. **UI.** Read the atoms in a route or component. `apps/web/src/routes/index.tsx` reads `notesAtom` with `useAtomValue` and calls the commands with `useAtomSet(..., { mode: "promise" })`.

A write that other clients must see also needs a change event on a stream. Follow the rules in [connection runtime](./connection-runtime.md#notes-snapshot-change-stream-and-write-replies).

When a change means that an older client and server can no longer talk, increase `STARTER_PROTOCOL_VERSION` in `packages/contracts/src/environment.ts`. A client then shows that it must be updated instead of failing on unknown messages.

## Add a migration

1. Create `apps/server/src/persistence/Migrations/003_<name>.ts`. Default-export an `Effect` that runs SQL through `SqlClient`, as `002_notes.ts` does.
2. Import it in `apps/server/src/persistence/Migrations.ts` and append `[3, "<name>", Migration0003]` to `migrationEntries`.
3. Use the migration from a repository, and test the repository on `Sqlite.layerMemory`, which applies every migration.

Never renumber, rename or edit a migration that has shipped. The runner skips every id at or below the highest one a database recorded. It refuses to start when a recorded id has a different name, because a database written by another build could then miss schema. Each migration runs in its own transaction, so a failure keeps the migrations before it.

## Checks

CI runs these on every push and before every release (`.github/workflows/ci.yml`):

```bash
pnpm fmt:check
pnpm lint
pnpm knip
pnpm typecheck
pnpm test
pnpm build
pnpm release:smoke
```

CI also fails when `apps/web/src/routeTree.gen.ts` differs from what the build generates. Commit that file after you add or rename a route.

After the build, CI launches the desktop app and saves a note in it. See [the desktop launch check](./testing.md#the-desktop-launch-check).

## Scripts

Repository scripts in `scripts/` are Effect programs that Node runs directly. Parse arguments with `effect/cli` (`Command`, `Flag`, `Argument`). Use `FileSystem`, `Path` and `ChildProcess` from `NodeServices.layer` instead of Node built-ins. Export the core functions so tests can import them, and run the command only under `if (import.meta.main)`. `scripts/dev-runner.ts` follows all of these.

`pnpm sync:repos` pulls the Effect source in `repos/effect` at the version in the pnpm catalog. Pass `--latest` for Effect's main branch, or `--dry-run` to print the git command.

## Rename the project

Run `pnpm rename` once, after `pnpm install` and before the first `pnpm dev:desktop`:

```bash
pnpm rename my-app --app-id com.acme.my-app
pnpm fmt
```

It rewrites every git-tracked text file outside `repos/`, then deletes itself and the `pnpm rename` script. Pass `--title "Acme Notes"` to set the product name. The [README](../README.md) lists the names it leaves unchanged.
