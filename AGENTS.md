# Electron Effect Starter

Desktop and browser starter built on Effect 4, Electron 45, React 19, TypeScript 7 (`@effect/tsgo`), Vite 8, Tailwind CSS 4, `@ui-sdk/react`, Turborepo, Vitest 5, Oxlint, and Oxfmt.

## Where code lives

- `apps/desktop`: Electron main process, sandboxed preload, schema-checked IPC bridge, child server supervisor, window lifecycle, and auto-updater.
- `apps/server`: Effect HTTP and WebSocket RPC server, auth and session store, worker-backed `node:sqlite` persistence, static asset serving, single-owner state directory lock, and trace setup with per-RPC spans in `observability/`. `persistence/Migrations/002_notes.ts` creates the sample notes table, separate from the core schema in `001_init.ts`.
- `apps/web`: React 19 UI with React Compiler, Tailwind CSS 4, `@ui-sdk/react`, TanStack Router, and `@effect/atom-react`.
- `packages/contracts`: Effect Schema wire contracts (RPC methods, HTTP API, auth, server config, desktop IPC and bootstrap, and the sample notes domain).
- `packages/shared`: Subpath-only runtime utilities (`HostProcess`, `Net`, `nodeSqliteClient`, `logging`, `observability` trace file sink and tracer, `otelEnvironment`, `httpObservability`, `atomicWrite`, `devProxy`, bootstrap tokens, frame splitting, test setup helpers). No root barrel.
- `packages/client-runtime`: Shared connection supervisor, WebSocket RPC session and client, auth handshake, and Effect atom factories. Subpath-only exports.
- `tooling/oxlint-plugin`: Custom Oxlint rules for Effect, React Compiler, and deterministic tests.
- `scripts`: Effect CLI scripts for dev orchestration, desktop artifact builds, release version alignment, update manifest merging, release smoke checks, mock updates, the one-time project rename, and syncing vendored reference repos. `linux-after-pack.ts` and `prepare-server-compile-cache.cjs` are electron-builder `afterPack` hooks, not CLI scripts.
- `repos/effect`: Read-only vendored Effect v4 source via git subtree. Never edit or import from `repos/effect`. Run `pnpm sync:repos` to update.

## Conventions

- **Effect services.** Define services with `Context.Service<Self, Shape>()("@starter/<package>/<Module>/<Name>")` (matching `@effect/language-service`'s `deterministicKeys` rule), keep `make` private, and export `layer = Layer.effect(Tag, make)`. Wrap reusable operations with `Effect.fn("Service.op")`.
- **Errors.** Use `Schema.TaggedError<Self, { readonly brand: unique symbol }>()("Tag", {...})`, never `Data.TaggedError`. Handle errors with `Effect.catchTags`.
- **Node builtins and host runtime.** Use namespace imports (`import * as NodeFS from "node:fs"`). Read platform, env, and process details through `@starter/shared/HostProcess` instead of `process.platform` or `process.env`.
- **Wire contracts and auth.** Declare every RPC method in `packages/contracts/src/rpc.ts` and assign its required scope in `apps/server/src/auth/RpcAuthorization.ts`.
- **UI.** Build controls with `@ui-sdk/react/*` entrypoints and `@ui-sdk/core/web.css`. Do not add manual `useMemo` or `useCallback` in `apps/web/src` because the React Compiler owns memoization.
- **Tests.** Use `@effect/vitest` (`it.effect` with `TestClock`, `it.live` only for real processes or sockets). Never use sleeps, polling loops, or wall-clock reads in tests. Run web DOM tests in real Chromium through `@vitest/browser-playwright` with `await using screen = await render(...)`.

## Docs

Open the page in `docs/` that matches your change:

- `docs/architecture.md`: processes, the IPC bridge, the bootstrap envelope, the state directory and its lock.
- `docs/effect-services.md`: service, error, layer and test layer rules, and every diagnostic and lint rule.
- `docs/connection-runtime.md`: connection phases, backoff, commands while disconnected, and the notes revision invariants.
- `docs/auth.md`: scopes, pairing links, sessions, WebSocket tickets, desktop sign-in, and the HTTP endpoints.
- `docs/testing.md`: what to test, `TestClock`, browser tests, fixtures and test commands.
- `docs/development.md`: dev modes, ports and worktree state, renderer debugging, adding an RPC method or a migration.
- `docs/release.md`: the release workflow, signing secrets, update feeds and `pnpm release:smoke`.
- `docs/observability.md`: trace files, the span record format, what is redacted, and OTLP export.

## Verification commands

- `pnpm typecheck` runs `effect-tsgo tsrs --noEmit` across all packages via Turborepo. `tsrs` is Effect's patched TypeScript 7 checker from `@effect/tsgo`, and it reports the Effect diagnostics set in `tsconfig.effect.json`.
- `pnpm lint` runs Oxlint with the custom plugin and reports unused disable directives.
- `pnpm fmt:check` verifies Oxfmt formatting.
- `pnpm knip` reports unused files, exports, and dependencies.
- `pnpm test` runs Vitest suites across all packages via Turborepo.
- `pnpm build` builds `apps/web`, `apps/server`, and `apps/desktop`.
- `pnpm release:smoke` checks the electron-builder configuration and update manifest merging offline.
- `pnpm dev` runs the web app and local server in browser mode. `pnpm dev:desktop` runs the Electron desktop app.
