# Effect services

Server, desktop and client features are Effect services. This page gives the rules for writing a service, an error, a layer and a test layer. `pnpm typecheck` and `pnpm lint` enforce most of them.

## Put a capability in a service, not in a handler

A server capability is a method on a service in its domain folder, such as `apps/server/src/notes/NotesService.ts`. Extend the service that owns the domain. Add a new service only when no service owns it.

A transport handler does three things. It receives the decoded request, calls one service method, and maps the service's errors to the transport's errors. The notes handlers in `apps/server/src/ws.ts` are the model:

```ts
[WS_METHODS.notesUpdate]: (payload) =>
	input.notes.update(payload).pipe(Effect.catchTags(storageDefects)),
```

Persistence, validation of domain rules, retries and multi-step work belong in the service. Logic written into a handler cannot be reused by another transport, and you can test it only through a socket.

Handlers do not check scopes. The `RpcScopeAuthorization` middleware checks every call, as [auth](./auth.md) explains.

## Shape of a service module

Write one module per service, in this order: imports, errors, the `Context.Service` class, a private `make`, and an exported `layer`. `apps/server/src/auth/EnvironmentAuthPolicy.ts` is a complete small example:

```ts
export class EnvironmentAuthPolicy extends Context.Service<
  EnvironmentAuthPolicy,
  { readonly descriptor: ServerAuthDescriptor }
>()("@starter/server/auth/EnvironmentAuthPolicy") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const { environmentId } = yield* ServerEnvironment.ServerEnvironment;
  return EnvironmentAuthPolicy.of({
    descriptor: {
      sessionCookieName: resolveSessionCookieName({/* ... */}),
    },
  });
});

export const layer = Layer.effect(EnvironmentAuthPolicy, make);
```

- **Key.** The service key is `@starter/<package>/<path under src>`, followed by the class name when it differs from the file name, such as `@starter/server/persistence/Notes/NotesRepository`. The `deterministicKeys` diagnostic fails the typecheck when a key does not match its file.
- **Interface.** In `apps/server`, export the interface as `FooShape` when another module names the type, as `NotesServiceShape` does. In `apps/desktop` and `packages/client-runtime`, write it inline and name it as `Foo["Service"]`. Follow the package you are in.
- **Dependencies.** Read them from the context with `yield*` inside `make`. Then the types of `make` and `layer` show what the service needs. Pass only configuration and plain values as arguments, as `ServerConfig.layer(config)` and `DesktopIpc.layer(ipcMain)` do.
- **`make` stays private.** Export it only when another module imports it. `pnpm knip` fails on an unused export.
- **Imports.** Import Effect modules as namespaces from subpaths: `import * as Effect from "effect/Effect"`. Import a service module the same way: `import * as NotesService from "./notes/NotesService.ts"`, then use `NotesService.NotesService` and `NotesService.layer`.
- **Host details.** Read the platform, architecture, environment, home directory and process arguments through `@starter/shared/HostProcess`, not `process`. Tests can then provide other values.

## Name reusable functions with `Effect.fn`

Write a reusable effectful function as `Effect.fn("Service.operation")(function* (...) { ... })`. The name becomes a tracing span. Keep `Effect.gen` for inline programs and for `make`. `PairingGrantStore.revoke` in `apps/server/src/auth/PairingGrantStore.ts` is an example:

```ts
const revoke = Effect.fn("PairingGrantStore.revoke")(function* (id: string) {
  const revokedAt = yield* DateTime.now;
  const revoked = yield* pairingLinks
    .revoke(id, revokedAt)
    .pipe(Effect.mapError(storeError("revoke a pairing link")));
  if (revoked) {
    yield* PubSub.publish(changes, { type: "pairingLinkRemoved", id });
  }
  return revoked;
});
```

Use `Effect.fnUntraced` only for a hot inner step that an outer span already covers, and say why beside it. `packages/shared/src/desktopBootstrapToken.ts` does this:

```ts
// Untraced: an inner step of the named callers below, run up to three times per check.
const deriveToken = Effect.fnUntraced(function* (secret: string, window: number) {
```

Pass combinators after the generator, such as `Effect.fn("name")(function* () {...}, Effect.scoped)`. Use `Effect.fn.Return<A, E, R>` when the generator needs an explicit return type.

## Errors

Define every failure as a `Schema.TaggedError` with a brand. Never use `Data.TaggedError` or extend `Error`. From `apps/desktop/src/ipc/DesktopIpc.ts`:

```ts
export class DesktopIpcRegistrationError extends Schema.TaggedError<
  DesktopIpcRegistrationError,
  { readonly brand: unique symbol }
>()("DesktopIpcRegistrationError", {
  channel: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to register the IPC handler for ${this.channel}.`;
  }
}
```

- **Fields.** Give the error structured fields: the resource, the operation, a reason literal. Build `message` from those fields.
- **Cause.** An error that wraps a lower failure keeps it as `cause: Schema.Defect()`. A domain error with nothing underneath, such as `NoteNotFoundError` in `packages/contracts/src/notes.ts`, has no cause.
- **Secrets.** Keep tokens, credentials and socket URLs out of fields and log annotations. Wrap a credential in `Redacted`, as `AuthBootstrapResult.sessionToken` does.
- **Wire errors.** An error that crosses RPC or HTTP lives in `packages/contracts`. Its message reaches the client, so treat the message as part of the contract.
- **Translation.** Map a service error to a transport error only in the transport. `apps/server/src/ws.ts` turns a storage failure into a logged defect, so SQLite details stay in the server log. `apps/server/src/auth/http.ts` maps `EnvironmentAuthCredentialError` to the `401` error in the contract.
- **Catching.** Catch known tags with `Effect.catchTags({ ... })`, even for one tag. Use `Effect.catch` only to handle the whole error channel.
- **Unions.** Export a union of a module's errors with `Schema.Union([...])`, as `DesktopBackendPortError` does in `apps/desktop/src/backend/DesktopBackendConfiguration.ts`.

## Layers

Export `layer = Layer.effect(Tag, make)`. Use `Layer.succeed` for a value that needs no effect, as `ServerConfig.layer(config)` does. Compose layers once, in the application entry point. `apps/server/src/server.ts` builds the server's graph:

```ts
export const layerAuth = EnvironmentAuth.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(SessionStore.layer, PairingGrantStore.layer)),
  Layer.provideMerge(Layer.mergeAll(EnvironmentAuthPolicy.layer, ServerSecretStore.layer)),
  Layer.provideMerge(ServerEnvironment.layer),
);
```

`apps/desktop/src/main.ts` and `apps/web/src/connection/runtime.ts` do the same for the desktop and the web client.

Run an effect only at a boundary that is not Effect code: an Electron callback, a React event, or a CLI entry. Capture the current context with `Effect.runPromiseWith(context)` or `Effect.runForkWith(context)` so the callback keeps the services, as `DesktopIpc` does. Never call `Effect.runPromise` inside an effect. The `runEffectInsideEffect` diagnostic reports it.

## Test layers

A service whose real layer touches the host exports a `layerTest` beside `layer`:

| Layer                                                                                         | What it replaces                                                     |
| --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `ServerConfig.layerTest(overrides)` in `apps/server/src/config.ts`                            | Creates a scoped temporary state directory and a config with port 0. |
| `Sqlite.layerMemory` in `apps/server/src/persistence/Sqlite.ts`                               | An in-memory database with every migration applied.                  |
| `DesktopConfig.layerTest(env)` in `apps/desktop/src/app/DesktopConfig.ts`                     | Reads config from the given environment map.                         |
| `DesktopIpc.layerTest(ipcMain)` in `apps/desktop/src/ipc/DesktopIpc.ts`                       | Trusts every sender, for a fake `ipcMain`.                           |
| `DesktopAppSettings.layerTest(settings)` in `apps/desktop/src/settings/DesktopAppSettings.ts` | Holds settings in memory.                                            |

Replace only real external dependencies. Run the logic under test through its real layer. See [testing](./testing.md).

## Diagnostics `effect-tsgo` enforces

`pnpm typecheck` runs `effect-tsgo tsrs --noEmit`, which reports the Effect language service diagnostics set to `error` in `tsconfig.effect.json`. A diagnostic at `error` fails the typecheck. These are the ones you meet most:

| Diagnostic                                                                                       | What it prevents                                                                                             |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `deterministicKeys`                                                                              | A service key that does not match its file path.                                                             |
| `missingEffectServiceDependency`, `leakingRequirements`                                          | A layer or service that hides a requirement from its type.                                                   |
| `runEffectInsideEffect`                                                                          | Running a nested runtime inside an effect.                                                                   |
| `effectFnOpportunity`                                                                            | A function that returns `Effect.gen` where `Effect.fn` belongs. Off in tests.                                |
| `preferSchemaTaggedError`, `extendsNativeError`, `schemaClassMissingBrand`                       | Errors that are not branded `Schema.TaggedError` classes.                                                    |
| `multipleCatchTag`, `catchIfTagToCatchTag`, `catchAllTagDispatchToCatchTag`                      | Error handling that should be one `catchTags`.                                                               |
| `nodeBuiltinImport`                                                                              | A `node:` import where an Effect platform service exists.                                                    |
| `processEnvInEffect`                                                                             | Reading `process.env` inside an effect.                                                                      |
| `globalDate`, `globalConsole`, `globalRandom`, `globalTimers`, `globalFetch`, `cryptoRandomUUID` | Host globals that bypass `Clock`, `Console`, `Random`, `HttpClient` and `SecureRandom`, which tests replace. |
| `tryCatchInEffectGen`, `unknownInEffectCatch`, `globalErrorInEffectFailure`                      | Untyped failures.                                                                                            |
| `schemaSyncInEffect`, `preferTypedSchemaDecoder`                                                 | Synchronous or untyped schema decoding in an effect.                                                         |

The file lists more rewrites, such as `unnecessaryEffectGen` and `effectMapVoid`. The editor offers a quick fix for most of them.

To turn one off for a line, write the reason in the directive:

```ts
// @effect-diagnostics-next-line nodeBuiltinImport:off - Version output must flush before Electron exits, without acquiring the runtime.
```

## Custom lint rules

`pnpm lint` runs Oxlint with the rules in `tooling/oxlint-plugin/rules`. `oxlint.config.ts` sets where each rule applies.

| Rule                                 | What it prevents                                                                          |
| ------------------------------------ | ----------------------------------------------------------------------------------------- |
| `starter/prefer-effect-fn`           | Reusable generator functions without `Effect.fn`. Off in tests.                           |
| `starter/prefer-catch-tags`          | `Effect.catchTag` where `Effect.catchTags` belongs.                                       |
| `starter/namespace-node-imports`     | Named imports from Node built-ins. Write `import * as NodeFS from "node:fs"`.             |
| `starter/no-global-process-runtime`  | Reading `process.platform` or `process.arch` outside `HostProcess`.                       |
| `starter/no-inline-schema-compile`   | Compiling a schema decoder or encoder inside a function body. Hoist it to module scope.   |
| `starter/require-suppression-reason` | A lint or type-checker suppression without a reason.                                      |
| `starter/no-low-value-comments`      | Comments that repeat the code, divide sections, or narrate tests, and commented-out code. |
| `starter/no-em-dash-copy`            | Em dashes in strings and JSX text in app and package source.                              |
| `starter/no-manual-memo`             | `useMemo`, `useCallback` and `memo` in `apps/web/src`. The React Compiler memoizes.       |
| `starter/no-hookless-use-function`   | A `use*` function that calls no hook, which the React Compiler skips.                     |
| `starter/no-unreasoned-state-sync`   | A React effect hook without a comment that says why it exists.                            |
| `starter/no-native-title-tooltip`    | The `title` attribute as a tooltip. Use the ui-sdk tooltip.                               |
| `starter/no-unscoped-has`            | A Tailwind `:has()` variant not anchored to a class, attribute, id or tag.                |

The test rules are listed in [testing](./testing.md#rules-that-lint-enforces).

`pnpm lint` also reports a disable directive that no longer suppresses anything.
