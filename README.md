# Electron Effect Starter

Start your desktop app on [Effect](https://effect.website) v4 with the hard parts already solved.

A serious desktop app needs more than a window. It needs a local backend that starts, restarts and shuts down cleanly, clients that stay connected, authentication, a secure renderer, and installers that update themselves. Each of these takes weeks to get right. This starter has all of them working together, so you begin with your own features.

## What's solved

- **A supervised local server.** The Electron shell runs an Effect HTTP and WebSocket server as a child process, restarts it with backoff if it crashes, and waits for it to stop before quitting.
- **One UI for desktop and browser.** The same React build runs in the desktop window and in any browser on your machine, over typed RPC with live updates.
- **Connections that recover.** Clients reconnect after a server restart or a laptop sleep without your feature code handling it.
- **Security by default.** The renderer is sandboxed behind a strict CSP, IPC is checked against schemas, and every client signs in, browsers included.
- **Releases.** Tagging a version runs the CI checks, then builds installers for macOS, Windows and Linux. Installed Linux and Windows apps update from GitHub Releases, and so do macOS apps once you set up signing.
- **Effect everywhere.** The server, the shell and the client share typed errors, services and layers. The Effect source is vendored, so coding agents write idiomatic Effect from day one.

A small notes feature shows where your code goes, from SQLite to the UI. Replace it with your app.

Built with Effect 4, Electron 45, React 19, TypeScript 7, Vite, Tailwind CSS 4, Turborepo, Vitest and oxlint.

## Get started

You need Node.js 24.10 or later (Node 26 recommended) and [pnpm](https://pnpm.io). `pnpm test` also runs the web tests in Playwright's Chromium, so install it once with `pnpm --filter @starter/web exec playwright install chromium`.

```bash
npx degit AdiRishi/electron-effect-starter my-app
cd my-app
rm -rf repos/effect
git init && git add -A && git commit -m "Start from electron-effect-starter"
git subtree add --prefix=repos/effect https://github.com/Effect-TS/effect.git effect@4.2.1 --squash
pnpm install
pnpm dev:desktop
```

`degit` copies the vendored Effect source in `repos/effect` without its git history, so the steps above add it back as a git subtree at the Effect version the app runs. That keeps `pnpm sync:repos` working for pulling in newer Effect source.

To run it in a browser instead, use `pnpm dev`. It opens your browser on a sign-in page and prints a pairing URL in the terminal. Open that URL to sign in, or paste its token on the sign-in page. Pass `--no-browser` if you do not want a browser to open.

<details>
<summary>Make it yours</summary>

The name appears as `electron-effect-starter`, `Electron Effect Starter` and the app ID `com.example.electron-effect-starter`. Rename the project after `pnpm install` and before the first `pnpm dev:desktop`, because the app keeps its data in `~/.electron-effect-starter`:

```bash
pnpm rename my-app --app-id com.acme.my-app
pnpm fmt
git commit -am "Rename to my-app"
```

The script rewrites every git-tracked text file outside `repos/`, then deletes itself and the `pnpm rename` command, because a second rename would match unrelated text. The product name defaults to the name in title case, such as `My App`. Pass `--title "Acme Notes"` to choose another.

The rename leaves these names unchanged. Edit them by hand if you want to change them:

- The `@starter/*` package scope.
- The `STARTER_*` environment variables.
- The `starter_session` cookie prefix.
- The `/.well-known/starter/*` server paths.
- The `starter` server command name.
- The macOS app category, the maintainer email and the package description in `scripts/build-desktop-artifact.ts`.

</details>

## Release signing

Release builds are unsigned unless you set these repository secrets. Linux builds are never signed. An unsigned macOS build gets no update feed, because macOS will not install an unsigned update.

macOS signing and notarization need all five secrets:

- `CSC_LINK`: your Developer ID Application certificate as a base64-encoded `.p12` file.
- `CSC_KEY_PASSWORD`: the password of that `.p12` file.
- `APPLE_API_KEY`: the raw contents of your App Store Connect API key `.p8` file.
- `APPLE_API_KEY_ID`: the ID of that key.
- `APPLE_API_ISSUER`: the issuer ID of that key.

Windows signing uses Azure Trusted Signing and needs all seven secrets:

- `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_CLIENT_SECRET`: a Microsoft Entra app that can sign with your certificate profile.
- `AZURE_TRUSTED_SIGNING_ENDPOINT`: the endpoint of your signing account's region, such as `https://eus.codesigning.azure.net/`.
- `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`: the name of your signing account.
- `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME`: the name of your certificate profile.
- `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME`: the common name on your certificate.

If any secret for a platform is missing, the release builds that platform unsigned.

## Credits

This starter is heavily inspired by [T3 Code](https://github.com/pingdotgg/t3code). Its architecture comes from T3 Code's desktop app, and its connection supervisor, server supervision, shutdown handling, IPC bridge and session model are ported from T3 Code's source. Thank you to the T3 Code team for building it in the open; this project would not exist without it.
