# Release

`.github/workflows/release.yml` builds installers for macOS, Windows and Linux and publishes them as a GitHub release. Installed apps update from that release.

## Cut a release

Use one of these:

- Push a tag `vX.Y.Z`. The release builds the tagged commit.
- Run the **Release** workflow from the Actions tab and enter the version without the `v`. The workflow creates the tag `vX.Y.Z` on the commit it ran on.

The version must be a stable `X.Y.Z`. The workflow rejects a prerelease such as `1.2.0-beta.1`, because every installed app reads one update feed.

## What the workflow does

1. **Checks.** It runs `.github/workflows/ci.yml`: format, lint, knip, typecheck, tests, build, the route tree check, `pnpm release:smoke`, and the [desktop launch check](./testing.md#the-desktop-launch-check). A failure stops the release.
2. **Bundles.** On Linux, it sets every package version to the release version with `scripts/update-release-package-versions.ts`, runs `pnpm build`, and uploads the web, server and Electron bundles. The bundles are plain JavaScript, so one job builds them for every platform.
3. **Desktop.** Five jobs package the bundles with `scripts/build-desktop-artifact.ts --skip-build`:

   | Platform | Architectures | Runner                             | Output           |
   | -------- | ------------- | ---------------------------------- | ---------------- |
   | macOS    | arm64, x64    | `macos-15`                         | DMG and zip      |
   | Linux    | x64, arm64    | `ubuntu-24.04`, `ubuntu-24.04-arm` | AppImage and deb |
   | Windows  | x64           | `windows-2025`                     | NSIS installer   |

   The macOS arm64 and Linux x64 jobs then run the [desktop launch check](./testing.md#the-desktop-launch-check) against the packaged app. A build that cannot open and save a note is not uploaded.

4. **Publish.** It merges the macOS update manifests and runs `gh release create v<version>` with every artifact and generated release notes.

The job needs no secret to publish. It uses the workflow's `GITHUB_TOKEN` with `contents: write`.

## Signing

Without secrets, the workflow builds every platform unsigned. Linux builds are never signed. Set these as repository secrets to sign.

### macOS

macOS signing and notarization need all five secrets:

| Secret             | Value                                                                                                                                          |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `CSC_LINK`         | Your Developer ID Application certificate, as a base64-encoded `.p12` file.                                                                    |
| `CSC_KEY_PASSWORD` | The password of that `.p12` file.                                                                                                              |
| `APPLE_API_KEY`    | The contents of your App Store Connect API key `.p8` file. The workflow writes it to a temporary file and passes the path to electron-builder. |
| `APPLE_API_KEY_ID` | The ID of that key.                                                                                                                            |
| `APPLE_API_ISSUER` | The issuer ID of that key.                                                                                                                     |

### Windows

Windows signing uses Azure Trusted Signing and needs all seven secrets:

| Secret                                                      | Value                                                                                        |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET` | A Microsoft Entra app that can sign with your certificate profile.                           |
| `AZURE_TRUSTED_SIGNING_ENDPOINT`                            | The endpoint of your signing account's region, such as `https://eus.codesigning.azure.net/`. |
| `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`                        | The name of your signing account.                                                            |
| `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME`            | The name of your certificate profile.                                                        |
| `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME`                      | The common name on your certificate.                                                         |

The packaging script also reads `AZURE_TRUSTED_SIGNING_FILE_DIGEST`, `AZURE_TRUSTED_SIGNING_TIMESTAMP_DIGEST` and `AZURE_TRUSTED_SIGNING_TIMESTAMP_RFC3161`. They default to `SHA256`, `SHA256` and `http://timestamp.acs.microsoft.com`, and the workflow does not set them.

### When secrets are missing

If any secret for a platform is missing, the workflow logs that signing is disabled and builds that platform unsigned. The release still succeeds.

- **Unsigned macOS** builds have no update feed, because macOS will not install an unsigned update. The app shows "Automatic updates on macOS require a signed release build." The build is signed ad hoc after the Electron fuses change, so it still launches.
- **Unsigned Windows** builds update as usual. Windows SmartScreen warns when a person runs the installer.

## Auto-update

The desktop app uses `electron-updater` with one channel, `latest`.

- **Feed.** A packaged build reads the GitHub releases of `GITHUB_REPOSITORY`, which Actions sets to the repository that runs the workflow. Set `STARTER_DESKTOP_UPDATE_REPOSITORY=owner/repo` at build time to read another repository.
- **Schedule.** The app checks 15 s after launch, then every hour. After a failed check it tries again in 2 minutes.
- **Consent.** The app never downloads or installs on its own. The update banner shows **Download update**, then **Restart to update**. Prereleases and downgrades are off.
- **Linux.** Only the AppImage and the deb update. A published AppImage has no version in its file name, so an update replaces the file in place.
- **Off switch.** `STARTER_DISABLE_AUTO_UPDATE=true` turns updates off in an installed app. Development builds never update.

### Manifests

electron-builder writes one manifest per feed: `latest-mac.yml`, `latest.yml` for Windows, and `latest-linux.yml` and `latest-linux-arm64.yml` for Linux. Both macOS jobs write `latest-mac.yml`. The x64 job renames its copy to `latest-mac-x64.yml`, and the publish job runs `scripts/merge-update-manifests.ts` to merge the two into one `latest-mac.yml` that lists both architectures. The merge fails if only one of the two exists. An unsigned release has neither, so there is nothing to merge.

Do not delete or rename the manifests on a published release. Installed apps read them to find updates.

## Check the release setup offline

```bash
pnpm release:smoke
```

`scripts/release-smoke.ts` builds the electron-builder configuration for each platform and feed without packaging anything. It checks these properties:

- An unsigned macOS build has no feed, and a signed one publishes to GitHub.
- Every build publishes to the single `latest` feed.
- Linux builds an AppImage and a deb, and a published AppImage has a versionless name.
- The Electron fuses keep `runAsNode` and drop the inspector arguments.
- Windows builds a differential NSIS package with `apps/desktop/resources/installer.nsh`.

It also merges a sample pair of macOS manifests. CI runs it on every push.

## Build installers locally

| Command                   | Output                                                                                                         |
| ------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `pnpm dist:desktop:dmg`   | A macOS DMG and zip for the host architecture. `dist:desktop:dmg:arm64` and `dist:desktop:dmg:x64` choose one. |
| `pnpm dist:desktop:linux` | A Linux x64 AppImage and deb.                                                                                  |
| `pnpm dist:desktop:win`   | A Windows NSIS installer.                                                                                      |

Artifacts go to `release/`. Run `pnpm dist:desktop:artifact --help` for the flags, such as `--arch`, `--signed`, `--keep-stage` and `--output-dir`.

To try an update without publishing one, build twice with `--mock-updates`, giving each build its own `--build-version`. These builds go to `release-mock/`. Run `pnpm start:mock-update-server` to serve that folder on port 3000, then start the older build with `STARTER_DESKTOP_MOCK_UPDATES=1`.
