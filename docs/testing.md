# Testing

Tests in the starter run on Vitest 5. Effect code uses `@effect/vitest`, and web components run in real Chromium. This page says what deserves a test, how to write each kind, and which helpers exist.

## What deserves a test

Commit a test when both of these hold:

1. It catches a realistic regression that types, schemas, lint and the existing tests miss.
2. A user would hit the regression, or it touches a high-consequence area: auth and scopes, data loss, migrations, connection recovery, process supervision, or the wire protocol.

Leave out tests for what the types already guarantee, trivial logic, callback wiring, mock call counts, copy, and layout tweaks. Before you add a test, name the regression it catches.

- **Test through the public interface.** Use the real layer of the service under test. Replace only true external dependencies: the network, Electron, the clock, or the host.
- **Extend before you add.** Add a case to the existing test file or table when one covers the behavior.
- **Test at one layer.** Pick the lowest layer that fails without the fix.
- **Keep browser tests for behavior that needs a browser.** A browser test file pays for its module graph before the first test runs. Move logic that a component calls into a plain function and give it a unit test.

## Effect tests

Write Effect tests with `it.effect` from `@effect/vitest`. `it.effect` runs on a `TestClock`, so `Effect.sleep` and timeouts advance only when the test calls `TestClock.adjust`. From `apps/server/src/auth/PairingGrantStore.test.ts`:

```ts
it.effect("a rejected code says whether it was unknown, expired or already used", () =>
  Effect.gen(function* () {
    const used = yield* issue();
    yield* consume(used.credential);
    const expiring = yield* issue();
    yield* TestClock.adjust("5 minutes");

    assert.deepStrictEqual(
      [
        yield* rejection("ZZZZZZZZZZZZZZZZ"),
        yield* rejection(expiring.credential),
        yield* rejection(used.credential),
      ],
      ["unknown", "expired", "unavailable"],
    );
  }).pipe(Effect.provide(layer())),
);
```

The same file builds its layer from real parts and an in-memory database:

```ts
const layer = (overrides?: Partial<ServerConfig.ServerConfigShape>) =>
  PairingGrantStore.layer.pipe(
    Layer.provide(AuthPairingLinks.layer),
    Layer.provide(Sqlite.layerMemory),
    Layer.provide(DatabaseMigrationProgress.layer),
    Layer.provide(ServerConfig.layerTest(overrides)),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
```

Use `it.live` only when the test needs the real clock because it drives a real process or socket. `apps/server/src/http.test.ts` serves real HTTP on `NodeHttpServer.layerTest`:

```ts
it.live("serves index.html with anti-framing headers for client-side routes", () =>
  withStaticServer(
    Effect.gen(function* () {
      const response = yield* HttpClient.get("/notes/42");

      assert.strictEqual(response.status, 200);
      assert.include(yield* response.text, "<p>app</p>");
      assert.strictEqual(response.headers["x-frame-options"], "DENY");
    }),
  ),
);
```

### Wait for the milestone, not for time

- Await the `Deferred`, take from the `Queue`, or read the stream event that marks the milestone.
- Do not loop on `Effect.yieldNow` or `Effect.sleep` until a condition holds.
- Do not read `Date.now()` or `performance.now()`. Assert on events and values, not on elapsed time.
- Do not pass a per-test timeout or a retry count. The suite timeout in `vitest.config.ts` is the ceiling, and `retry` is 0.
- A skipped test needs a tracking issue on the line above: `// quarantine: #1234 <why>`.

## Web browser tests

Web tests named `*.browser.test.ts` or `*.browser.test.tsx` run in headless Chromium through `@vitest/browser-playwright`. Other web tests run in Node. `apps/web/vitest.config.ts` defines the two projects, `unit` and `browser`. There is no jsdom.

Render with `await using screen = await render(...)` from `apps/web/test/render.tsx`. Disposal unmounts the tree when the test ends, pass or fail. Assert with `expect.element`, which waits for the condition. From `apps/web/src/components/ConnectionStatusBadge.browser.test.tsx`:

```tsx
it("sends a browser whose session was rejected back to sign-in", async () => {
  await using screen = await renderBadge(
    blocked("authentication", "The session is no longer valid."),
    { desktop: false },
  );

  await expect.element(screen.getByRole("status")).toHaveTextContent("Blocked");
  await expect.element(screen.getByRole("button", { name: "Sign in again" })).toBeVisible();
});
```

- `render` wraps the tree in a memory router at `/`. Pass `{ router: "/path" }` for another start location, or `{ router: false }` for none.
- `rerender` needs a new element on each call.
- Do not wait on animation frames, transitions or real timers. Use `fakeTimers()` from `render.tsx` when the test drives time.
- Use `stubGlobal(name, value)` from `render.tsx` to replace one global for one test.
- Do not use lifecycle hooks or module-level mutable state.

## Helpers and fixtures

| Helper                                         | File                                                                 | Use                                                                                                           |
| ---------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `render`, `fakeTimers`, `stubGlobal`           | `apps/web/test/render.tsx`                                           | Render a component for one test, fake timers, replace a global.                                               |
| `FakeDesktopBridge`                            | `apps/web/test/desktopBridge.ts`                                     | A `window.desktopBridge` that holds update state and pushes changes. Methods a test does not override reject. |
| Browser setup                                  | `apps/web/test/browserSetup.tsx`                                     | Clears storage before each test, mounts the overlay host, and makes ui-sdk warnings throw.                    |
| `TARGET`, `SERVER_CONFIG`, `preparedFor`       | `packages/client-runtime/src/testing/fixtures.ts`                    | A connection target and server config for client-runtime tests.                                               |
| `makeTestRpcClient(handlers)`                  | `packages/client-runtime/src/testing/fixtures.ts`                    | An RPC client served in process. Methods without a handler never answer.                                      |
| `ServerConfig.layerTest`, `Sqlite.layerMemory` | `apps/server/src/config.ts`, `apps/server/src/persistence/Sqlite.ts` | A temporary state directory and an in-memory, migrated database.                                              |
| `starterEnv.ts`                                | `packages/shared/src/testing/starterEnv.ts`                          | Removes ambient `STARTER_*` variables before tests run. Set `STARTER_TEST_KEEP_ENV=1` to keep them.           |
| `longTempDir.ts`                               | `packages/shared/src/testing/longTempDir.ts`                         | Gives Windows a long-form temporary path.                                                                     |

[Effect services](./effect-services.md#test-layers) lists the other test layers.

## Rules that lint enforces

`pnpm lint` reports these in test files:

| Rule                                         | What it prevents                                                          |
| -------------------------------------------- | ------------------------------------------------------------------------- |
| `starter/no-manual-effect-runtime-in-tests`  | Building or running an Effect runtime by hand. Use `@effect/vitest`.      |
| `starter/no-real-time-wait-in-tests`         | Waiting on the real clock.                                                |
| `starter/no-wall-clock-in-tests`             | `Date.now`, `new Date()`, `performance.now` and `process.hrtime`.         |
| `starter/no-polling-loop-in-tests`           | Loops that spin until a condition holds.                                  |
| `starter/no-test-timeout-or-unreasoned-skip` | Per-test timeouts and retries, and skips without a tracking issue.        |
| `starter/no-test-in-loop`                    | Tests declared in a `for` loop. Use `it.each` or `it.effect.each`.        |
| `starter/require-disposable-render`          | Web tests that manage React roots, `act` or lifecycle hooks by hand.      |
| `starter/no-frame-waits-in-browser-tests`    | Waiting on animation frames, transitions or real timers in browser tests. |
| `starter/no-dom-test-environment`            | Per-file Vitest environments and DOM emulator imports.                    |

## The desktop launch check

`scripts/smoke-desktop-app.ts` starts the real desktop app with an empty state directory and attaches to it over the Chrome DevTools port. It clicks **New note**, types a title, saves, and waits for the title in the notes list. A pass proves that the window opens, the preload bridge works, the desktop app signs in, the RPC session connects, and SQLite accepts a write. No unit test covers that chain.

CI runs it after the build against the unpackaged app. The release workflow runs it against the packaged macOS arm64 and Linux x64 apps before it uploads them. On failure, the job uploads a screenshot of each open window and the app's logs.

Run it locally after `pnpm build`:

```bash
node scripts/smoke-desktop-app.ts \
  --executable "$(node apps/desktop/scripts/ensure-electron-runtime.mjs)" \
  --app apps/desktop
```

The unpackaged app runs the server from `apps/server/src/bin.ts`, so this run does not load the server bundle. Only the release run does.

## Commands

Install Chromium for the browser tests once:

```bash
pnpm --filter @starter/web exec playwright install chromium
```

| Command                                                                        | Runs                                     |
| ------------------------------------------------------------------------------ | ---------------------------------------- |
| `pnpm test`                                                                    | Every package's tests through Turborepo. |
| `pnpm --filter @starter/server test`                                           | One package's tests.                     |
| `pnpm --filter @starter/server exec vitest run src/notes/NotesService.test.ts` | One file.                                |
| `pnpm --filter @starter/web exec vitest run --project browser`                 | Only the web browser tests.              |
| `pnpm --filter @starter/web exec vitest run --project unit`                    | Only the web unit tests.                 |
