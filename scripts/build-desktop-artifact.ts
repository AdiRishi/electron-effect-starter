#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@starter/shared/HostProcess";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import { ChildProcess } from "effect/process";
import * as YAML from "yaml";

import rootPackageJson from "../package.json" with { type: "json" };
import desktopPackageJson from "../apps/desktop/package.json" with { type: "json" };
import serverPackageJson from "../apps/server/package.json" with { type: "json" };
import { resolvePnpmCommand } from "./lib/pnpm-command.ts";
import {
  ReleasePackageManifestError,
  releasePackageFiles,
  updateReleasePackageVersions,
} from "./update-release-package-versions.ts";

export const DESKTOP_APP_ID = "com.example.electron-effect-starter";
export const DESKTOP_PRODUCT_NAME = "Electron Effect Starter";
const LINUX_EXECUTABLE_NAME = "electron-effect-starter";
const DEFAULT_MOCK_UPDATE_SERVER_PORT = 3000;

const BuildPlatform = Schema.Literals(["mac", "linux", "win"]);
export type BuildPlatform = typeof BuildPlatform.Type;
const BuildArch = Schema.Literals(["arm64", "x64"]);
export type BuildArch = typeof BuildArch.Type;

const PLATFORM_CONFIG = {
  mac: { cliFlag: "--mac", defaultTarget: "dmg" },
  linux: { cliFlag: "--linux", defaultTarget: "AppImage" },
  win: { cliFlag: "--win", defaultTarget: "nsis" },
} as const satisfies Record<BuildPlatform, { cliFlag: string; defaultTarget: string }>;

const WorkspaceConfig = Schema.Struct({
  catalog: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  overrides: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  patchedDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  allowBuilds: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
  minimumReleaseAge: Schema.optional(Schema.Number),
  minimumReleaseAgeExclude: Schema.optional(Schema.Array(Schema.String)),
});
type WorkspaceConfig = typeof WorkspaceConfig.Type;
const decodeWorkspaceConfig = Schema.decodeUnknownEffect(WorkspaceConfig);
const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeReleasePackageManifest = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

export class UnsupportedHostBuildPlatformError extends Schema.TaggedError<
  UnsupportedHostBuildPlatformError,
  { readonly brand: unique symbol }
>()("UnsupportedHostBuildPlatformError", { hostPlatform: Schema.String }) {
  override get message(): string {
    return `Cannot infer a desktop build platform on ${this.hostPlatform}; pass --platform.`;
  }
}

export class MissingDesktopBuildInputError extends Schema.TaggedError<
  MissingDesktopBuildInputError,
  { readonly brand: unique symbol }
>()("MissingDesktopBuildInputError", { inputPath: Schema.String }) {
  override get message(): string {
    return `Missing build output ${this.inputPath}. Run \`pnpm build\` or drop --skip-build.`;
  }
}

export class DesktopBuildDependencyResolutionError extends Schema.TaggedError<
  DesktopBuildDependencyResolutionError,
  { readonly brand: unique symbol }
>()("DesktopBuildDependencyResolutionError", {
  packageName: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return `Cannot resolve the staged dependency ${this.packageName}: ${this.detail}`;
  }
}

export class DesktopBuildManifestRestoreError extends Schema.TaggedError<
  DesktopBuildManifestRestoreError,
  { readonly brand: unique symbol }
>()("DesktopBuildManifestRestoreError", { failures: Schema.Array(ReleasePackageManifestError) }) {
  override get message(): string {
    return `Failed to restore release manifests: ${this.failures.map((failure) => failure.filePath).join(", ")}`;
  }
}

export class DesktopBuildAlreadyRunningError extends Schema.TaggedError<
  DesktopBuildAlreadyRunningError,
  { readonly brand: unique symbol }
>()("DesktopBuildAlreadyRunningError", { lockPath: Schema.String }) {
  override get message(): string {
    return `Another desktop build owns '${this.lockPath}'. Wait for it to finish. If a build was killed, confirm no desktop build is running, inspect and restore any changed release manifests, then remove this lock.`;
  }
}

export class BuildCommandFailedError extends Schema.TaggedError<
  BuildCommandFailedError,
  { readonly brand: unique symbol }
>()("BuildCommandFailedError", { label: Schema.String, exitCode: Schema.Number }) {
  override get message(): string {
    return `${this.label} exited with code ${this.exitCode}.`;
  }
}

export class DesktopBuildNoArtifactsProducedError extends Schema.TaggedError<
  DesktopBuildNoArtifactsProducedError,
  { readonly brand: unique symbol }
>()("DesktopBuildNoArtifactsProducedError", { distPath: Schema.String }) {
  override get message(): string {
    return `electron-builder produced no artifacts in ${this.distPath}.`;
  }
}

type PublishConfig =
  | { readonly provider: "github"; readonly owner: string; readonly repo: string }
  | { readonly provider: "generic"; readonly url: string };

/** Unsigned macOS builds get no feed: Squirrel.Mac refuses to install an unsigned update. */
const resolvePublishConfig = Effect.fn("resolvePublishConfig")(function* (input: {
  readonly platform: BuildPlatform;
  readonly signed: boolean;
  readonly mockUpdates: boolean;
  readonly mockUpdateServerPort: number | undefined;
}) {
  if (input.platform === "mac" && !input.signed) return null;
  const env = yield* Config.all({
    updateRepository: Config.String("STARTER_DESKTOP_UPDATE_REPOSITORY").pipe(Config.option),
    githubRepository: Config.String("GITHUB_REPOSITORY").pipe(Config.option),
  });
  const repository =
    Option.getOrUndefined(env.updateRepository)?.trim() ||
    Option.getOrUndefined(env.githubRepository)?.trim();
  const [owner, repo, ...rest] = repository?.split("/") ?? [];
  if (owner && repo && rest.length === 0) {
    return { provider: "github", owner, repo } satisfies PublishConfig;
  }
  if (input.mockUpdates) {
    return {
      provider: "generic",
      url: `http://localhost:${input.mockUpdateServerPort ?? DEFAULT_MOCK_UPDATE_SERVER_PORT}`,
    } satisfies PublishConfig;
  }
  return null;
});

const AzureTrustedSigningOptionsConfig = Config.all({
  publisherName: Config.String("AZURE_TRUSTED_SIGNING_PUBLISHER_NAME"),
  endpoint: Config.String("AZURE_TRUSTED_SIGNING_ENDPOINT"),
  certificateProfileName: Config.String("AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME"),
  codeSigningAccountName: Config.String("AZURE_TRUSTED_SIGNING_ACCOUNT_NAME"),
  fileDigest: Config.String("AZURE_TRUSTED_SIGNING_FILE_DIGEST").pipe(Config.withDefault("SHA256")),
  timestampDigest: Config.String("AZURE_TRUSTED_SIGNING_TIMESTAMP_DIGEST").pipe(
    Config.withDefault("SHA256"),
  ),
  timestampRfc3161: Config.String("AZURE_TRUSTED_SIGNING_TIMESTAMP_RFC3161").pipe(
    Config.withDefault("http://timestamp.acs.microsoft.com"),
  ),
});

export interface CreateBuildConfigInput {
  readonly platform: BuildPlatform;
  readonly target: string;
  readonly version: string;
  readonly signed: boolean;
  readonly mockUpdates: boolean;
  readonly mockUpdateServerPort: number | undefined;
}

export const createBuildConfig = Effect.fn("createBuildConfig")(function* (
  input: CreateBuildConfigInput,
) {
  const publish = yield* resolvePublishConfig(input);
  const path = yield* Path.Path;
  const scriptsDir = path.join(yield* RepoRoot, "scripts");
  const azureSignOptions =
    input.platform === "win" && input.signed ? yield* AzureTrustedSigningOptionsConfig : undefined;

  return {
    appId: DESKTOP_APP_ID,
    productName: DESKTOP_PRODUCT_NAME,
    artifactName: "Electron-Effect-Starter-${version}-${arch}.${ext}",
    directories: { buildResources: "apps/desktop/resources", output: "dist" },
    files: ["!**/*.map"],
    // electron-builder keeps buildResources out of the ASAR, so the app and its Linux desktop entry
    // read the window icon from <resources>/resources.
    extraResources: [
      { from: "apps/desktop/resources", to: "resources", filter: ["icon.png", "icon.ico"] },
    ],
    // Staged dependencies ship N-API prebuilds, so there is nothing to compile for Electron.
    npmRebuild: false,
    electronFuses: {
      // The app starts its server by running this binary as Node.
      runAsNode: true,
      enableNodeCliInspectArguments: false,
      // Flipping fuses voids an ad hoc signature, and nothing re-signs an unsigned macOS build.
      resetAdHocDarwinSignature: input.platform === "mac" && !input.signed,
    },
    // Without an explicit null, electron-builder infers a GitHub feed from tokens in the env.
    publish: publish === null ? null : [publish],
    // Every release, including a prerelease version, publishes to the single `latest` feed.
    detectUpdateChannel: false,
    afterPack: path.join(
      scriptsDir,
      input.platform === "linux" ? "linux-after-pack.ts" : "prepare-server-compile-cache.cjs",
    ),
    toolsets: input.platform === "linux" ? { appimage: "1.0.3" } : undefined,
    // Platform sections stay undefined off their platform; JSON encoding drops them.
    mac:
      input.platform === "mac"
        ? {
            target: input.target === "dmg" ? ["dmg", "zip"] : [input.target],
            icon: "icon.icns",
            category: "public.app-category.developer-tools",
          }
        : undefined,
    linux:
      input.platform === "linux"
        ? {
            target: input.target === "AppImage" ? ["AppImage", "deb"] : [input.target],
            executableName: LINUX_EXECUTABLE_NAME,
            icon: "icon.png",
            category: "Development",
            maintainer: `${DESKTOP_PRODUCT_NAME} <maintainers@example.com>`,
            // Names the installed entry after desktopName, which also sets its StartupWMClass.
            syncDesktopName: true,
          }
        : undefined,
    deb:
      input.platform === "linux"
        ? {
            // Debian 13 and Ubuntu 24.04 use 64-bit-time names; retain old-name fallbacks.
            depends: [
              "libasound2t64 | libasound2",
              "libatspi2.0-0t64 | libatspi2.0-0",
              "libgbm1",
              "libgtk-3-0t64 | libgtk-3-0",
              "libnotify4",
              "libnss3",
              "libsecret-1-0",
              "libuuid1",
              "libxss1",
              "libxtst6",
              "xdg-utils",
            ],
          }
        : undefined,
    // electron-updater replaces an AppImage in place only when its name has no version.
    appImage:
      input.platform === "linux" && publish !== null
        ? { artifactName: "Electron-Effect-Starter-${arch}.${ext}" }
        : undefined,
    win:
      input.platform === "win"
        ? { target: [input.target], icon: "icon.ico", azureSignOptions }
        : undefined,
    nsis:
      input.platform === "win"
        ? { differentialPackage: true, include: "apps/desktop/resources/installer.nsh" }
        : undefined,
  };
});

export type DesktopBuildConfig = Effect.Success<ReturnType<typeof createBuildConfig>>;

/** `catalog:` resolves against the workspace catalog; workspace packages are already bundled. */
const resolveStageDependencies = Effect.fn("resolveStageDependencies")(function* (
  manifests: ReadonlyArray<Readonly<Record<string, string>>>,
  catalog: Readonly<Record<string, string>>,
) {
  const resolved: Record<string, string> = {};
  for (const dependencies of manifests) {
    for (const [name, spec] of Object.entries(dependencies)) {
      if (spec.startsWith("workspace:")) continue;
      const version = spec === "catalog:" ? catalog[name] : spec;
      if (version === undefined) {
        return yield* new DesktopBuildDependencyResolutionError({
          packageName: name,
          detail: "missing from the pnpm-workspace.yaml catalog.",
        });
      }
      const existing = resolved[name];
      if (existing !== undefined && existing !== version) {
        return yield* new DesktopBuildDependencyResolutionError({
          packageName: name,
          detail: `apps/server and apps/desktop require different versions (${existing} vs ${version}).`,
        });
      }
      resolved[name] = version;
    }
  }
  return resolved;
});

const overridePackageName = (selector: string) => {
  const target = selector.split(">").at(-1) ?? selector;
  const versionSeparator = target.lastIndexOf("@");
  return versionSeparator > 0 ? target.slice(0, versionSeparator) : target;
};

function createStageWorkspaceConfig(input: {
  readonly platform: BuildPlatform;
  readonly arch: BuildArch;
  readonly workspace: WorkspaceConfig;
  readonly stageDependencies: Readonly<Record<string, string>>;
}) {
  const catalog = input.workspace.catalog ?? {};
  const overrides = Object.fromEntries(
    Object.entries(input.workspace.overrides ?? {}).map(([selector, value]) => [
      selector,
      value === "catalog:" ? (catalog[overridePackageName(selector)] ?? value) : value,
    ]),
  );
  const patchedDependencies = Object.fromEntries(
    Object.entries(input.workspace.patchedDependencies ?? {}).filter(([key]) =>
      Object.hasOwn(input.stageDependencies, overridePackageName(key)),
    ),
  );
  return {
    // The stage installs for the target, which can differ from the host in a cross build.
    supportedArchitectures: {
      os: [input.platform === "mac" ? "darwin" : input.platform === "win" ? "win32" : "linux"],
      cpu: [input.arch],
      ...(input.platform === "linux" ? { libc: ["glibc"] } : {}),
    },
    overrides,
    patchedDependencies,
    ...(input.workspace.allowBuilds ? { allowBuilds: input.workspace.allowBuilds } : {}),
    ...(input.workspace.minimumReleaseAge === undefined
      ? {}
      : { minimumReleaseAge: input.workspace.minimumReleaseAge }),
    ...(input.workspace.minimumReleaseAgeExclude
      ? { minimumReleaseAgeExclude: input.workspace.minimumReleaseAgeExclude }
      : {}),
  };
}

const runCommand = Effect.fn("runCommand")(function* (input: {
  readonly label: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}) {
  const pnpm = yield* resolvePnpmCommand(input.args, input.env);
  const exitCode = yield* ChildProcess.make(pnpm.command, pnpm.args, {
    cwd: input.cwd,
    env: input.env,
    extendEnv: false,
    shell: pnpm.shell,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  }).pipe(
    Effect.flatMap((child) => child.exitCode),
    Effect.scoped,
  );
  if (exitCode !== 0) {
    return yield* new BuildCommandFailedError({ label: input.label, exitCode });
  }
});

// electron-builder's config dumps sit beside the installers but are not release assets.
const BUILDER_DEBUG_FILES = new Set(["builder-debug.yml", "builder-effective-config.yaml"]);

/** Copies installers, update manifests and blockmaps; skips unpacked app directories. */
const copyBuildArtifacts = Effect.fn("copyBuildArtifacts")(function* (
  stageDistDir: string,
  outputDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(outputDir, { recursive: true });
  const copied: Array<string> = [];
  for (const entry of yield* fs.readDirectory(stageDistDir)) {
    const from = path.join(stageDistDir, entry);
    if (BUILDER_DEBUG_FILES.has(entry) || (yield* fs.stat(from)).type !== "File") continue;
    const to = path.join(outputDir, entry);
    yield* fs.copyFile(from, to);
    copied.push(to);
  }
  return copied;
});

interface BuildOptions {
  readonly platform: BuildPlatform;
  readonly target: string;
  readonly arch: BuildArch;
  readonly version: string;
  readonly outputDir: string;
  readonly skipBuild: boolean;
  readonly keepStage: boolean;
  readonly signed: boolean;
  readonly mockUpdates: boolean;
  readonly mockUpdateServerPort: number | undefined;
}

const RepoRoot = Effect.flatMap(Effect.service(Path.Path), (path) =>
  path.fromFileUrl(new URL("..", import.meta.url)),
);

export const readWorkspaceConfig = Effect.fn("readWorkspaceConfig")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = yield* RepoRoot;
  const workspaceYaml = yield* fs.readFileString(path.join(repoRoot, "pnpm-workspace.yaml"));
  return yield* decodeWorkspaceConfig(YAML.parse(workspaceYaml));
});

const withDesktopBuildLock = Effect.fn("withDesktopBuildLock")(function* <A, E, R>(
  repoRoot: string,
  build: Effect.Effect<A, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lockPath = path.join(repoRoot, ".desktop-build.lock");
  return yield* Effect.acquireUseRelease(
    fs
      .makeDirectory(lockPath)
      .pipe(
        Effect.mapError((error) =>
          error.reason._tag === "AlreadyExists"
            ? new DesktopBuildAlreadyRunningError({ lockPath })
            : error,
        ),
      ),
    // Stop packaging children and finish stage cleanup before another build can enter.
    () => build.pipe(Effect.scoped),
    (_, exit) =>
      fs
        .remove(lockPath, { recursive: true })
        .pipe(
          Effect.catch((error) =>
            Exit.isFailure(exit) ? Effect.logError(error) : Effect.fail(error),
          ),
        ),
  );
});

// The artifact entry point holds the checkout lock through staging/packaging,
// so it calls this implementation without reacquiring its own lock.
const buildDesktopBundlesUnlocked = Effect.fn("buildDesktopBundlesUnlocked")(function* (
  repoRoot: string,
  appVersion: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostEnvironment = yield* HostProcess.Environment;
  yield* Effect.acquireUseRelease(
    Effect.forEach(releasePackageFiles, (relativePath) =>
      Effect.gen(function* () {
        const filePath = path.join(repoRoot, relativePath);
        const contents = yield* fs.readFileString(filePath);
        const needsRestore = yield* decodeReleasePackageManifest(contents).pipe(
          Effect.map((manifest) => manifest.version !== appVersion),
          // Let alignment report invalid manifests after any preceding writes.
          Effect.orElseSucceed(() => false),
        );
        return { filePath, contents, needsRestore };
      }),
    ),
    () =>
      Effect.gen(function* () {
        yield* updateReleasePackageVersions(appVersion, { rootDir: repoRoot });
        // The compiler must stop reading the aligned manifests before restoration.
        yield* runCommand({
          label: "pnpm build",
          args: ["run", "build"],
          cwd: repoRoot,
          env: hostEnvironment,
        });
      }),
    (originals, exit) =>
      Effect.gen(function* () {
        const [, failures] = yield* Effect.partition(
          originals.filter(({ needsRestore }) => needsRestore),
          ({ filePath, contents }) =>
            fs
              .writeFileString(filePath, contents)
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ReleasePackageManifestError({ operation: "write", filePath, cause }),
                ),
              ),
        );
        if (failures.length === 0) return;
        const error = new DesktopBuildManifestRestoreError({ failures });
        if (Exit.isFailure(exit)) {
          // Cleanup must not hide the original build or alignment failure.
          yield* Effect.logError(error);
        } else {
          return yield* error;
        }
      }),
  );
});

export const buildDesktopBundles = Effect.fn("buildDesktopBundles")(
  (repoRoot: string, appVersion: string) =>
    withDesktopBuildLock(repoRoot, buildDesktopBundlesUnlocked(repoRoot, appVersion)),
);

const buildDesktopArtifactUnlocked = Effect.fn("buildDesktopArtifactUnlocked")(function* (
  options: BuildOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = yield* RepoRoot;
  const hostEnvironment = yield* HostProcess.Environment;

  if (!options.skipBuild) {
    yield* Effect.logInfo("[desktop-artifact] Building web, server and desktop bundles...");
    yield* buildDesktopBundlesUnlocked(repoRoot, options.version);
  }

  const inputs = {
    desktopDist: path.join(repoRoot, "apps/desktop/dist-electron"),
    desktopResources: path.join(repoRoot, "apps/desktop/resources"),
    serverDist: path.join(repoRoot, "apps/server/dist"),
    webDist: path.join(repoRoot, "apps/web/dist"),
  };
  for (const required of [
    path.join(inputs.desktopDist, "boot.cjs"),
    path.join(inputs.serverDist, "bin.mjs"),
    path.join(inputs.webDist, "index.html"),
  ]) {
    if (!(yield* fs.exists(required))) {
      return yield* new MissingDesktopBuildInputError({ inputPath: required });
    }
  }

  const workspace = yield* readWorkspaceConfig();
  const stageDependencies = yield* resolveStageDependencies(
    [serverPackageJson.dependencies, desktopPackageJson.dependencies],
    workspace.catalog ?? {},
  );
  const electronVersion = workspace.catalog?.electron;
  if (electronVersion === undefined) {
    return yield* new DesktopBuildDependencyResolutionError({
      packageName: "electron",
      detail: "missing from the pnpm-workspace.yaml catalog.",
    });
  }

  const stageRoot = yield* (options.keepStage ? fs.makeTempDirectory : fs.makeTempDirectoryScoped)({
    prefix: `starter-desktop-${options.platform}-stage-`,
  });
  const stageAppDir = path.join(stageRoot, "app");
  yield* Effect.logInfo(`[desktop-artifact] Staging the app in ${stageAppDir}...`);
  yield* fs.makeDirectory(path.join(stageAppDir, "apps/desktop"), { recursive: true });
  yield* fs.makeDirectory(path.join(stageAppDir, "apps/server"), { recursive: true });
  yield* fs.copy(inputs.desktopDist, path.join(stageAppDir, "apps/desktop/dist-electron"));
  yield* fs.copy(inputs.desktopResources, path.join(stageAppDir, "apps/desktop/resources"));
  yield* fs.copy(inputs.serverDist, path.join(stageAppDir, "apps/server/dist"));
  yield* fs.copy(inputs.webDist, path.join(stageAppDir, "apps/server/dist/client"));

  const stageWorkspace = createStageWorkspaceConfig({
    platform: options.platform,
    arch: options.arch,
    workspace,
    stageDependencies,
  });
  if (Object.keys(stageWorkspace.patchedDependencies).length > 0) {
    yield* fs.copy(path.join(repoRoot, "patches"), path.join(stageAppDir, "patches"));
  }
  yield* fs.writeFileString(
    path.join(stageAppDir, "pnpm-workspace.yaml"),
    YAML.stringify(stageWorkspace),
  );
  const stagePackageJson = {
    name: LINUX_EXECUTABLE_NAME,
    version: options.version,
    private: true,
    description: "Desktop and browser starter built on Effect and Electron.",
    // The .deb target refuses to build without a homepage.
    homepage: "https://example.com",
    author: { name: DESKTOP_PRODUCT_NAME, email: "maintainers@example.com" },
    packageManager: rootPackageJson.packageManager,
    main: `apps/desktop/${desktopPackageJson.main}`,
    // Matches resolveLinuxDesktopEntryName in apps/desktop, which Electron uses for WM_CLASS.
    desktopName: `${DESKTOP_APP_ID}.desktop`,
    build: yield* createBuildConfig(options),
    dependencies: stageDependencies,
    devDependencies: { electron: electronVersion },
  };
  yield* fs.writeFileString(
    path.join(stageAppDir, "package.json"),
    `${yield* encodeJsonString(stagePackageJson)}\n`,
  );

  // The staged package.json exists only for this build, so no lockfile can match it, and a
  // CI-default frozen install would reject it. Direct dependencies come pinned from the catalog.
  yield* Effect.logInfo("[desktop-artifact] Installing production dependencies...");
  yield* runCommand({
    label: "pnpm install --prod",
    args: ["install", "--prod", "--no-frozen-lockfile"],
    cwd: stageAppDir,
    env: hostEnvironment,
  });

  const builderEnv: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(hostEnvironment).filter(([, value]) => value !== undefined && value !== ""),
  );
  // electron-builder picks its node_modules collector from the user agent (`pnpm/<version>`).
  builderEnv.npm_config_user_agent = rootPackageJson.packageManager.replace("@", "/");
  if (options.platform === "win") {
    // Windows signs only through Azure Trusted Signing. Off Windows,
    // electron-builder's signtool manager would read CSC_LINK (the macOS
    // certificate) as a Windows certificate.
    delete builderEnv.CSC_LINK;
    delete builderEnv.CSC_KEY_PASSWORD;
  }
  if (!options.signed) {
    builderEnv.CSC_IDENTITY_AUTO_DISCOVERY = "false";
    for (const key of [
      "CSC_LINK",
      "CSC_KEY_PASSWORD",
      "APPLE_API_KEY",
      "APPLE_API_KEY_ID",
      "APPLE_API_ISSUER",
    ]) {
      delete builderEnv[key];
    }
  }

  yield* Effect.logInfo(
    `[desktop-artifact] Building ${options.platform}/${options.target} (arch=${options.arch}, version=${options.version})...`,
  );
  yield* runCommand({
    label: "electron-builder",
    args: [
      "--filter",
      "@starter/desktop",
      "exec",
      "electron-builder",
      "--projectDir",
      stageAppDir,
      PLATFORM_CONFIG[options.platform].cliFlag,
      `--${options.arch}`,
      "--publish",
      "never",
    ],
    cwd: repoRoot,
    env: builderEnv,
  });

  const stageDistDir = path.join(stageAppDir, "dist");
  const artifacts = yield* copyBuildArtifacts(stageDistDir, options.outputDir);
  if (artifacts.length === 0) {
    return yield* new DesktopBuildNoArtifactsProducedError({ distPath: stageDistDir });
  }
  yield* Effect.logInfo("[desktop-artifact] Done.").pipe(Effect.annotateLogs({ artifacts }));
});

const buildDesktopArtifact = Effect.fn("buildDesktopArtifact")(function* (options: BuildOptions) {
  const repoRoot = yield* RepoRoot;
  return yield* withDesktopBuildLock(repoRoot, buildDesktopArtifactUnlocked(options));
});

const BuildEnvConfig = Config.all({
  platform: Config.schema(BuildPlatform, "STARTER_DESKTOP_PLATFORM").pipe(Config.option),
  target: Config.String("STARTER_DESKTOP_TARGET").pipe(Config.option),
  arch: Config.schema(BuildArch, "STARTER_DESKTOP_ARCH").pipe(Config.option),
  version: Config.String("STARTER_DESKTOP_VERSION").pipe(Config.option),
  outputDir: Config.String("STARTER_DESKTOP_OUTPUT_DIR").pipe(Config.option),
  skipBuild: Config.Boolean("STARTER_DESKTOP_SKIP_BUILD").pipe(Config.withDefault(false)),
  keepStage: Config.Boolean("STARTER_DESKTOP_KEEP_STAGE").pipe(Config.withDefault(false)),
  signed: Config.Boolean("STARTER_DESKTOP_SIGNED").pipe(Config.withDefault(false)),
  mockUpdates: Config.Boolean("STARTER_DESKTOP_MOCK_UPDATES").pipe(Config.withDefault(false)),
  mockUpdateServerPort: Config.Port("STARTER_DESKTOP_MOCK_UPDATE_SERVER_PORT").pipe(Config.option),
});

const HOST_BUILD_PLATFORMS: Partial<Record<NodeJS.Platform, BuildPlatform>> = {
  darwin: "mac",
  linux: "linux",
  win32: "win",
};

const firstSome = <A>(...options: ReadonlyArray<Option.Option<A>>): Option.Option<A> =>
  options.find(Option.isSome) ?? Option.none();

const resolveBuildOptions = Effect.fn("resolveBuildOptions")(function* (input: {
  readonly platform: Option.Option<BuildPlatform>;
  readonly target: Option.Option<string>;
  readonly arch: Option.Option<BuildArch>;
  readonly buildVersion: Option.Option<string>;
  readonly outputDir: Option.Option<string>;
  readonly skipBuild: Option.Option<boolean>;
  readonly keepStage: Option.Option<boolean>;
  readonly signed: Option.Option<boolean>;
  readonly mockUpdates: Option.Option<boolean>;
  readonly mockUpdateServerPort: Option.Option<number>;
}) {
  const env = yield* BuildEnvConfig;
  const path = yield* Path.Path;
  const hostPlatform = yield* HostProcess.Platform;
  const hostArch = yield* HostProcess.Architecture;

  const platform =
    Option.getOrUndefined(firstSome(input.platform, env.platform)) ??
    HOST_BUILD_PLATFORMS[hostPlatform];
  if (platform === undefined) {
    return yield* new UnsupportedHostBuildPlatformError({ hostPlatform });
  }
  const mockUpdates = Option.getOrElse(input.mockUpdates, () => env.mockUpdates);

  return {
    platform,
    target: Option.getOrElse(
      firstSome(input.target, env.target),
      () => PLATFORM_CONFIG[platform].defaultTarget,
    ),
    arch: Option.getOrElse(firstSome(input.arch, env.arch), () =>
      hostArch === "arm64" ? "arm64" : "x64",
    ),
    version: Option.getOrElse(
      firstSome(input.buildVersion, env.version),
      () => desktopPackageJson.version,
    ),
    outputDir: path.resolve(
      yield* RepoRoot,
      Option.getOrElse(firstSome(input.outputDir, env.outputDir), () =>
        mockUpdates ? "release-mock" : "release",
      ),
    ),
    skipBuild: Option.getOrElse(input.skipBuild, () => env.skipBuild),
    keepStage: Option.getOrElse(input.keepStage, () => env.keepStage),
    signed: Option.getOrElse(input.signed, () => env.signed),
    mockUpdates,
    mockUpdateServerPort: Option.getOrUndefined(
      firstSome(input.mockUpdateServerPort, env.mockUpdateServerPort),
    ),
  } satisfies BuildOptions;
});

const buildDesktopArtifactCli = Command.make("build-desktop-artifact", {
  platform: Flag.Literals("platform", BuildPlatform.literals).pipe(
    Flag.withDescription("Target platform (env: STARTER_DESKTOP_PLATFORM). Defaults to the host."),
    Flag.optional,
  ),
  target: Flag.String("target").pipe(
    Flag.withDescription("electron-builder target such as dmg, AppImage or nsis."),
    Flag.optional,
  ),
  arch: Flag.Literals("arch", BuildArch.literals).pipe(
    Flag.withDescription("Target architecture (env: STARTER_DESKTOP_ARCH). Defaults to the host."),
    Flag.optional,
  ),
  buildVersion: Flag.String("build-version").pipe(
    Flag.withDescription(
      "Compiled bundle and desktop package version (env: STARTER_DESKTOP_VERSION). Defaults to apps/desktop.",
    ),
    Flag.optional,
  ),
  outputDir: Flag.String("output-dir").pipe(
    Flag.withDescription("Artifact directory (env: STARTER_DESKTOP_OUTPUT_DIR)."),
    Flag.optional,
  ),
  skipBuild: Flag.Boolean("skip-build").pipe(
    Flag.withDescription("Package the existing dist outputs without running `pnpm build`."),
    Flag.optional,
  ),
  keepStage: Flag.Boolean("keep-stage").pipe(
    Flag.withDescription("Keep the staged app directory for inspection."),
    Flag.optional,
  ),
  signed: Flag.Boolean("signed").pipe(
    Flag.withDescription(
      "Enable signing/notarization discovery; Windows uses Azure Trusted Signing (env: STARTER_DESKTOP_SIGNED).",
    ),
    Flag.optional,
  ),
  mockUpdates: Flag.Boolean("mock-updates").pipe(
    Flag.withDescription("Point the update feed at scripts/mock-update-server.ts."),
    Flag.optional,
  ),
  mockUpdateServerPort: Flag.Int("mock-update-server-port").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
    Flag.withDescription("Mock update server port (env: STARTER_DESKTOP_MOCK_UPDATE_SERVER_PORT)."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription("Package the desktop app with electron-builder."),
  Command.withHandler((input) => Effect.flatMap(resolveBuildOptions(input), buildDesktopArtifact)),
);

if (import.meta.main) {
  Command.run(buildDesktopArtifactCli, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(Logger.layer([Logger.consolePretty()]), NodeServices.layer)),
    NodeRuntime.runMain,
  );
}
