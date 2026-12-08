import {
  DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE,
  DESKTOP_UPDATE_IN_PROGRESS_TTL_MS,
  DESKTOP_UPDATE_INSTALL_RECORD_FILE,
  DESKTOP_UPDATE_RESTART_MARKER_FILE,
  DesktopUpdateChannel,
  DesktopUpdateInProgressMarker,
  DesktopUpdateInstallRecord,
  DesktopUpdateRestartMarker,
  type DesktopUpdateChannel as DesktopUpdateChannelValue,
  type DesktopUpdateState,
} from "@starter/contracts";
import { writeFileStringAtomically } from "@starter/shared/atomicWrite";
import { compareSemverVersions } from "@starter/shared/semver";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopBackendConfiguration from "../backend/DesktopBackendConfiguration.ts";
import * as DesktopBackendManager from "../backend/DesktopBackendManager.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { UPDATE_STATE_CHANNEL } from "../ipc/channels.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import { allowsPrerelease, updaterChannelName } from "./updateChannels.ts";
import {
  createInitialDesktopUpdateState,
  reduceDesktopUpdateStateOnCheckFailure,
  reduceDesktopUpdateStateOnCheckStart,
  reduceDesktopUpdateStateOnDownloadComplete,
  reduceDesktopUpdateStateOnDownloadFailure,
  reduceDesktopUpdateStateOnDownloadLost,
  reduceDesktopUpdateStateOnDownloadProgress,
  reduceDesktopUpdateStateOnDownloadStart,
  reduceDesktopUpdateStateOnInstallFailure,
  reduceDesktopUpdateStateOnNoUpdate,
  reduceDesktopUpdateStateOnUpdateAvailable,
  resolveNotAppliedInstallVersion,
} from "./updateMachine.ts";

const AUTO_UPDATE_STARTUP_DELAY = Duration.seconds(15);
const AUTO_UPDATE_POLL_INTERVAL = Duration.hours(1);
const AUTO_UPDATE_RETRY_DELAY = Duration.minutes(2);

type UpdateAction = "check" | "download" | "install" | "channel";

const UpdateInfo = Schema.Struct({
  version: Schema.String,
  downloadedFile: Schema.optional(Schema.String),
});
const DownloadProgressInfo = Schema.Struct({ percent: Schema.Number });
const decodeUpdateInfo = Schema.decodeUnknownEffect(UpdateInfo);
const decodeDownloadProgressInfo = Schema.decodeUnknownEffect(DownloadProgressInfo);
const InstallRecordJson = Schema.fromJsonString(DesktopUpdateInstallRecord);
const decodeInstallRecord = Schema.decodeUnknownEffect(InstallRecordJson);
const encodeInstallRecord = Schema.encodeEffect(InstallRecordJson);
const encodeInProgressMarker = Schema.encodeEffect(
  Schema.fromJsonString(DesktopUpdateInProgressMarker),
);
const encodeRestartMarker = Schema.encodeEffect(Schema.fromJsonString(DesktopUpdateRestartMarker));

const currentIsoTimestamp = DateTime.now.pipe(Effect.map(DateTime.formatIso));

export class DesktopUpdateActionInProgressError extends Schema.TaggedError<DesktopUpdateActionInProgressError>()(
  "DesktopUpdateActionInProgressError",
  {
    action: Schema.Literals(["check", "download", "install", "channel"]),
    requestedChannel: DesktopUpdateChannel,
  },
) {
  override get message(): string {
    return `Cannot change the update channel to ${this.requestedChannel} while an update ${this.action} is in progress.`;
  }
}

export class DesktopUpdateChannelPersistenceError extends Schema.TaggedError<DesktopUpdateChannelPersistenceError>()(
  "DesktopUpdateChannelPersistenceError",
  {
    channel: DesktopUpdateChannel,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to persist the ${this.channel} update channel.`;
  }
}

export const DesktopUpdateSetChannelError = Schema.Union([
  DesktopUpdateActionInProgressError,
  DesktopUpdateChannelPersistenceError,
]);
export type DesktopUpdateSetChannelError = typeof DesktopUpdateSetChannelError.Type;

export class DesktopUpdates extends Context.Service<
  DesktopUpdates,
  {
    readonly getState: Effect.Effect<DesktopUpdateState>;
    readonly configure: Effect.Effect<void, never, Scope.Scope>;
    readonly setChannel: (
      channel: DesktopUpdateChannelValue,
    ) => Effect.Effect<DesktopUpdateState, DesktopUpdateSetChannelError>;
    readonly check: (reason: string) => Effect.Effect<DesktopUpdateState>;
    readonly download: Effect.Effect<DesktopUpdateState>;
    readonly install: Effect.Effect<DesktopUpdateState>;
  }
>()("@starter/desktop/updates/DesktopUpdates") {}

const {
  logInfo: logUpdaterInfo,
  logWarning: logUpdaterWarning,
  logError: logUpdaterError,
} = DesktopObservability.makeComponentLogger("desktop-updater");

/** First line only, with URLs and credentials removed: updater errors can echo signed feed URLs. */
export function redactUpdateErrorMessage(message: string): string {
  return (message.split(/[\r\n]/, 1)[0] ?? "")
    .replace(/\b(?:https?|file):\/\/[^\s"'<>]+/gi, "[redacted URL]")
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;]+/gi, "[redacted credential]")
    .replace(
      /\b[\w-]*(?:token|password|secret|credential|api[_-]?key)[\w-]*\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "[redacted credential]",
    )
    .slice(0, 512);
}

const describeCause = (cause: unknown): string =>
  redactUpdateErrorMessage(
    Cause.isCause(cause)
      ? Cause.pretty(cause)
      : cause instanceof Error
        ? cause.message
        : String(cause),
  );

/** Why automatic updates cannot run in this build, or null when they can. */
export function getAutoUpdateDisabledReason(args: {
  readonly isDevelopment: boolean;
  readonly isPackaged: boolean;
  readonly platform: NodeJS.Platform;
  readonly appImage: boolean;
  readonly isDebPackage: boolean;
  readonly disabledByEnv: boolean;
  readonly hasUpdateFeedConfig: boolean;
}): string | null {
  if (!args.hasUpdateFeedConfig) {
    return "Automatic updates are not available because no update feed is configured.";
  }
  if (args.isDevelopment || !args.isPackaged) {
    return "Automatic updates are only available in packaged production builds.";
  }
  if (args.disabledByEnv) {
    return "Automatic updates are disabled by the STARTER_DISABLE_AUTO_UPDATE setting.";
  }
  if (args.platform === "linux" && !args.appImage && !args.isDebPackage) {
    return "Automatic updates on Linux require the AppImage or the .deb package.";
  }
  return null;
}

/** The stable channel never offers a prerelease build, whatever the feed returns. */
export const isOfferableVersion = (version: string, channel: DesktopUpdateChannelValue) =>
  allowsPrerelease(channel) || !version.includes("-");

function shouldBroadcastDownloadProgress(state: DesktopUpdateState, nextPercent: number) {
  if (state.status !== "downloading" || state.downloadPercent === null) return true;
  return (
    Math.floor(nextPercent / 10) !== Math.floor(state.downloadPercent / 10) || nextPercent === 100
  );
}

const isOffered = (state: DesktopUpdateState) =>
  state.status === "available" || state.status === "downloaded";

const make = Effect.gen(function* () {
  const config = yield* DesktopConfig.DesktopConfig;
  const backend = yield* DesktopBackendManager.DesktopBackendManager;
  const desktopState = yield* DesktopState.DesktopState;
  const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
  const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;

  const activeActionRef = yield* Ref.make(Option.none<UpdateAction>());
  const updaterConfiguredRef = yield* Ref.make(false);
  const lastCheckFailedRef = yield* Ref.make(false);
  const backendWasRunningRef = yield* Ref.make(false);
  const downloadedFileRef = yield* Ref.make(Option.none<string>());
  const notAppliedVersionRef = yield* Ref.make(Option.none<string>());
  const updateStateRef = yield* Ref.make<DesktopUpdateState>(
    createInitialDesktopUpdateState(
      environment.appVersion,
      DesktopAppSettings.defaultUpdateChannelFor(environment.appVersion),
    ),
  );

  const setState = (state: DesktopUpdateState) =>
    Ref.set(updateStateRef, state).pipe(
      Effect.andThen(electronWindow.sendAll(UPDATE_STATE_CHANNEL, state)),
    );
  const updateState = (f: (state: DesktopUpdateState) => DesktopUpdateState) =>
    Ref.get(updateStateRef).pipe(Effect.flatMap((state) => setState(f(state))));

  const tryStartAction = (action: UpdateAction) =>
    Ref.modify(activeActionRef, (active) =>
      Option.isSome(active) ? [false, active] : [true, Option.some(action)],
    );
  const finishAction = (action: UpdateAction) =>
    Ref.update(activeActionRef, (active) =>
      Option.isSome(active) && active.value === action ? Option.none() : active,
    );

  const runtimeDir = path.join(environment.stateDir, "runtime");
  const restartMarkerPath = path.join(runtimeDir, DESKTOP_UPDATE_RESTART_MARKER_FILE);
  const inProgressMarkerPath = path.join(runtimeDir, DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE);
  const installRecordPath = path.join(runtimeDir, DESKTOP_UPDATE_INSTALL_RECORD_FILE);
  const writeFile = (filePath: string, contents: string) =>
    writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  const removeFile = (filePath: string) =>
    fileSystem.remove(filePath, { force: true }).pipe(Effect.ignore);

  const writeInstallMarkers = Effect.fn("DesktopUpdates.writeInstallMarkers")(
    function* (targetVersion: string) {
      const now = yield* Clock.currentTimeMillis;
      yield* writeFile(
        restartMarkerPath,
        yield* encodeRestartMarker({ targetVersion, writtenAt: now }),
      );
      yield* writeFile(
        inProgressMarkerPath,
        yield* encodeInProgressMarker({
          startedAt: now,
          expiresAt: now + DESKTOP_UPDATE_IN_PROGRESS_TTL_MS,
        }),
      );
      yield* writeFile(
        installRecordPath,
        yield* encodeInstallRecord({ fromVersion: environment.appVersion, targetVersion }),
      );
    },
    Effect.catch((error) =>
      logUpdaterWarning("could not write the update install markers", { error: error.message }),
    ),
  );
  const removeInstallMarkers = Effect.all(
    [
      removeFile(restartMarkerPath),
      removeFile(inProgressMarkerPath),
      removeFile(installRecordPath),
    ],
    { discard: true },
  );

  const readNotAppliedInstallVersion = fileSystem.readFileString(installRecordPath).pipe(
    Effect.flatMap(decodeInstallRecord),
    Effect.option,
    Effect.map((record) =>
      Option.flatMap(record, (value) =>
        Option.fromNullishOr(resolveNotAppliedInstallVersion(value, environment.appVersion)),
      ),
    ),
  );

  const isDebPackage =
    environment.platform === "linux" && environment.isPackaged
      ? yield* fileSystem.readFileString(path.join(environment.resourcesPath, "package-type")).pipe(
          Effect.map((packageType) => packageType.trim() === "deb"),
          Effect.orElseSucceed(() => false),
        )
      : false;

  const resolveDisabledReason = Effect.gen(function* () {
    const hasAppUpdateYml = yield* fileSystem
      .exists(environment.appUpdateYmlPath)
      .pipe(Effect.orElseSucceed(() => false));
    return Option.fromNullishOr(
      getAutoUpdateDisabledReason({
        isDevelopment: environment.isDevelopment,
        isPackaged: environment.isPackaged,
        platform: environment.platform,
        appImage: Option.isSome(config.appImagePath),
        isDebPackage,
        disabledByEnv: config.disableAutoUpdate,
        hasUpdateFeedConfig: hasAppUpdateYml || config.mockUpdates,
      }),
    );
  });

  const baseUpdateState = (
    channel: DesktopUpdateChannelValue,
    disabledReason: Option.Option<string>,
  ) =>
    Ref.get(notAppliedVersionRef).pipe(
      Effect.map((notApplied): DesktopUpdateState => {
        const enabled = Option.isNone(disabledReason);
        return {
          ...createInitialDesktopUpdateState(environment.appVersion, channel),
          enabled,
          status: enabled ? "idle" : "disabled",
          message: Option.match(disabledReason, {
            onSome: (reason) => reason,
            onNone: () =>
              Option.match(notApplied, {
                onNone: () => null,
                onSome: (version) => `The update to ${version} did not install.`,
              }),
          }),
        };
      }),
    );

  const applyUpdaterChannel = Effect.fn("DesktopUpdates.applyUpdaterChannel")(function* (
    channel: DesktopUpdateChannelValue,
  ) {
    yield* electronUpdater.setChannel(updaterChannelName(channel));
    yield* electronUpdater.setAllowPrerelease(allowsPrerelease(channel));
    // An older build can lack migrations this one ran.
    yield* electronUpdater.setAllowDowngrade(false);
    yield* logUpdaterInfo("using update channel", { channel });
  });

  const runCheck = Effect.fn("DesktopUpdates.runCheck")(function* (reason: string) {
    const state = yield* Ref.get(updateStateRef);
    // An offer stays on screen while re-checking, so finding it again changes nothing.
    if (!isOffered(state)) {
      yield* setState(reduceDesktopUpdateStateOnCheckStart(state, yield* currentIsoTimestamp));
    }
    yield* logUpdaterInfo("checking for updates", { reason });
    yield* electronUpdater.checkForUpdates.pipe(
      Effect.andThen(Ref.set(lastCheckFailedRef, false)),
      Effect.catchTags({
        ElectronUpdaterCheckForUpdatesError: Effect.fn("DesktopUpdates.handleCheckFailure")(
          function* (error) {
            yield* Ref.set(lastCheckFailedRef, true);
            const failedAt = yield* currentIsoTimestamp;
            yield* updateState((current) =>
              // A failed check does not withdraw the offer an earlier check found.
              current.status === "available"
                ? { ...current, checkedAt: failedAt }
                : reduceDesktopUpdateStateOnCheckFailure(current, error.message, failedAt),
            );
            yield* logUpdaterError(error.message, { cause: describeCause(error.cause) });
          },
        ),
      }),
    );
  });

  /** Returns whether a check ran; a busy or disabled updater skips it. */
  const checkForUpdates = Effect.fn("DesktopUpdates.checkForUpdates")(function* (reason: string) {
    if (yield* Ref.get(desktopState.quitting)) return false;
    if (!(yield* Ref.get(updaterConfiguredRef))) return false;
    const state = yield* Ref.get(updateStateRef);
    if (state.status === "disabled" || state.status === "downloading") return false;
    if (!(yield* tryStartAction("check"))) {
      yield* logUpdaterInfo("skipping update check while another update action runs", { reason });
      return false;
    }
    yield* runCheck(reason).pipe(
      Effect.onInterrupt(() => setState(state)),
      Effect.ensuring(finishAction("check")),
    );
    return true;
  });

  const downloadAvailableUpdate = Effect.fn("DesktopUpdates.downloadAvailableUpdate")(function* () {
    const state = yield* Ref.get(updateStateRef);
    if (!(yield* Ref.get(updaterConfiguredRef)) || state.status !== "available") return false;
    if (!(yield* tryStartAction("download"))) return false;
    return yield* Effect.gen(function* () {
      yield* setState(reduceDesktopUpdateStateOnDownloadStart(state));
      yield* logUpdaterInfo("downloading update", { version: state.availableVersion });
      yield* electronUpdater.downloadUpdate;
      return true;
    }).pipe(
      Effect.catchTags({
        ElectronUpdaterDownloadUpdateError: Effect.fn("DesktopUpdates.handleDownloadFailure")(
          function* (error) {
            yield* updateState((current) =>
              reduceDesktopUpdateStateOnDownloadFailure(current, error.message),
            );
            yield* logUpdaterError(error.message, { cause: describeCause(error.cause) });
            return false;
          },
        ),
      }),
      Effect.onInterrupt(() =>
        updateState((current) => (current.status === "downloading" ? state : current)),
      ),
      Effect.ensuring(finishAction("download")),
    );
  });

  const recoverFailedInstall = Effect.fn("DesktopUpdates.recoverFailedInstall")(function* (
    message: string,
  ) {
    yield* Ref.set(desktopState.quitting, false);
    yield* removeInstallMarkers;
    if (yield* Ref.getAndSet(backendWasRunningRef, false)) {
      yield* backend.start;
    }
    yield* updateState((current) => reduceDesktopUpdateStateOnInstallFailure(current, message));
  });

  const downloadedFileMissing = Ref.get(downloadedFileRef).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(false),
        onSome: (file) =>
          fileSystem.exists(file).pipe(
            Effect.map((exists) => !exists),
            Effect.orElseSucceed(() => false),
          ),
      }),
    ),
  );

  const installDownloadedUpdate = Effect.fn("DesktopUpdates.installDownloadedUpdate")(function* () {
    const state = yield* Ref.get(updateStateRef);
    const targetVersion = state.downloadedVersion;
    if (
      (yield* Ref.get(desktopState.quitting)) ||
      !(yield* Ref.get(updaterConfiguredRef)) ||
      targetVersion === null ||
      !(state.status === "downloaded" || state.errorContext === "install")
    ) {
      return;
    }
    if (!(yield* tryStartAction("install"))) return;

    yield* Ref.set(desktopState.quitting, true);
    yield* Effect.gen(function* () {
      yield* writeInstallMarkers(targetVersion);
      // stop clears desiredRunning, so record whether recovery must restart it first.
      yield* Ref.set(backendWasRunningRef, (yield* backend.snapshot).desiredRunning);
      // quitAndInstall can outrun scope finalizers; the backend must get its SIGTERM first.
      yield* backend.stop({ timeout: DesktopBackendConfiguration.BACKEND_QUIT_STOP_TIMEOUT });
      yield* electronUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true });
    }).pipe(
      Effect.catchTags({
        ElectronUpdaterQuitAndInstallError: (error) =>
          recoverFailedInstall(error.message).pipe(
            Effect.andThen(logUpdaterError(error.message, { cause: describeCause(error.cause) })),
          ),
      }),
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          recoverFailedInstall("The update could not be installed.").pipe(
            Effect.andThen(
              logUpdaterError("desktop update install failed unexpectedly", {
                cause: describeCause(cause),
              }),
            ),
          ),
      ),
      Effect.onInterrupt(() =>
        Ref.set(desktopState.quitting, false).pipe(Effect.andThen(removeInstallMarkers)),
      ),
      Effect.ensuring(finishAction("install")),
    );
  });

  const install = Effect.gen(function* () {
    const retained = yield* Ref.get(updateStateRef);
    // A cache cleaner can delete the archive; the installer would then fail every attempt.
    if (retained.downloadedVersion !== null && (yield* downloadedFileMissing)) {
      yield* logUpdaterWarning("the downloaded update file is gone; downloading it again", {
        version: retained.downloadedVersion,
      });
      yield* updateState(reduceDesktopUpdateStateOnDownloadLost);
      if (!(yield* downloadAvailableUpdate())) return;
    } else if (
      retained.downloadedVersion !== null &&
      (yield* checkForUpdates("install")) &&
      (yield* Ref.get(updateStateRef)).status === "available"
    ) {
      // A download can be hours old: a release published since replaces it before restarting.
      const refreshed = yield* Ref.get(updateStateRef);
      if (
        refreshed.availableVersion === null ||
        compareSemverVersions(refreshed.availableVersion, retained.downloadedVersion) <= 0
      ) {
        yield* setState(retained);
      } else if (!(yield* downloadAvailableUpdate())) {
        return;
      }
    }
    yield* installDownloadedUpdate();
  }).pipe(Effect.withSpan("DesktopUpdates.install"));

  // A check can fire before the network is back, as right after a wake. It gets one retry.
  const pollForUpdates = Effect.fn("DesktopUpdates.pollForUpdates")(function* (poller: string) {
    if (!(yield* checkForUpdates(poller))) return;
    if (!(yield* Ref.get(lastCheckFailedRef))) return;
    yield* Effect.sleep(AUTO_UPDATE_RETRY_DELAY);
    if (yield* Ref.get(lastCheckFailedRef)) yield* checkForUpdates(`${poller}-retry`);
  });

  const startUpdatePollers = Effect.gen(function* () {
    yield* Effect.sleep(AUTO_UPDATE_STARTUP_DELAY).pipe(
      Effect.andThen(pollForUpdates("startup")),
      Effect.forkScoped,
    );
    yield* Effect.sleep(AUTO_UPDATE_POLL_INTERVAL).pipe(
      Effect.andThen(pollForUpdates("poll")),
      Effect.forever,
      Effect.forkScoped,
    );
    // A machine that slept through releases checks when it wakes, not at the next interval.
    const resumes = yield* Queue.sliding<void>(1);
    yield* powerMonitor.on("resume", () => {
      Queue.offerUnsafe(resumes, undefined);
    });
    yield* Queue.take(resumes).pipe(
      Effect.andThen(Effect.sleep(AUTO_UPDATE_STARTUP_DELAY)),
      Effect.andThen(pollForUpdates("resume")),
      Effect.forever,
      Effect.forkScoped,
    );
  }).pipe(Effect.withSpan("DesktopUpdates.startPollers"));

  const logEventFailure = (event: string) => (cause: Cause.Cause<unknown>) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.void
      : logUpdaterWarning("failed to handle updater event", {
          event,
          cause: describeCause(cause),
        });

  const handleUpdateAvailable = (raw: unknown) =>
    decodeUpdateInfo(raw).pipe(
      Effect.flatMap(
        Effect.fnUntraced(function* (info) {
          const state = yield* Ref.get(updateStateRef);
          const checkedAt = yield* currentIsoTimestamp;
          if (!isOfferableVersion(info.version, state.channel)) {
            yield* logUpdaterInfo("ignoring update outside the selected channel", {
              version: info.version,
              channel: state.channel,
            });
            yield* setState(reduceDesktopUpdateStateOnNoUpdate(state, checkedAt));
            return;
          }
          if (isOffered(state) && state.availableVersion === info.version) return;
          yield* setState(
            reduceDesktopUpdateStateOnUpdateAvailable(state, info.version, checkedAt),
          );
          yield* logUpdaterInfo("update available", { version: info.version });
        }),
      ),
      Effect.catchCause(logEventFailure("update-available")),
      Effect.withSpan("DesktopUpdates.handleUpdateAvailable"),
    );

  const handleUpdateNotAvailable = Effect.gen(function* () {
    const checkedAt = yield* currentIsoTimestamp;
    yield* updateState((state) => reduceDesktopUpdateStateOnNoUpdate(state, checkedAt));
    yield* logUpdaterInfo("no updates available");
  }).pipe(Effect.withSpan("DesktopUpdates.handleUpdateNotAvailable"));

  const handleUpdaterError = Effect.fn("DesktopUpdates.handleUpdaterError")(function* (
    cause: unknown,
  ) {
    const activeAction = yield* Ref.get(activeActionRef);
    const message = describeCause(cause);
    if (Option.isSome(activeAction) && activeAction.value === "install") {
      yield* recoverFailedInstall(message);
    } else if (Option.isNone(activeAction)) {
      const checkedAt = yield* currentIsoTimestamp;
      yield* updateState((current) => ({
        ...current,
        status: "error",
        message,
        checkedAt,
        downloadPercent: null,
        canRetry: current.availableVersion !== null || current.downloadedVersion !== null,
      }));
    }
    yield* logUpdaterError("desktop updater reported an error", {
      cause: message,
      action: Option.getOrNull(activeAction),
    });
  });

  const handleDownloadProgress = (raw: unknown) =>
    decodeDownloadProgressInfo(raw).pipe(
      Effect.flatMap((progress) =>
        updateState((state) =>
          shouldBroadcastDownloadProgress(state, progress.percent) || state.message !== null
            ? reduceDesktopUpdateStateOnDownloadProgress(state, Math.floor(progress.percent))
            : state,
        ),
      ),
      Effect.catchCause(logEventFailure("download-progress")),
    );

  const handleUpdateDownloaded = (raw: unknown) =>
    decodeUpdateInfo(raw).pipe(
      Effect.flatMap(
        Effect.fnUntraced(function* (info) {
          const state = yield* Ref.get(updateStateRef);
          // A download can finish after a channel switch moved on; never offer that build.
          if (!isOfferableVersion(info.version, state.channel)) {
            if (state.status === "downloading") {
              yield* setState(
                reduceDesktopUpdateStateOnNoUpdate(state, yield* currentIsoTimestamp),
              );
            }
            return;
          }
          yield* Ref.set(downloadedFileRef, Option.fromNullishOr(info.downloadedFile));
          yield* setState(reduceDesktopUpdateStateOnDownloadComplete(state, info.version));
          yield* logUpdaterInfo("update downloaded", { version: info.version });
        }),
      ),
      Effect.catchCause(logEventFailure("update-downloaded")),
      Effect.withSpan("DesktopUpdates.handleUpdateDownloaded"),
    );

  const configure = Effect.gen(function* () {
    const context = yield* Effect.context<never>();
    const runEffect = (effect: Effect.Effect<void>) => {
      void Effect.runPromiseWith(context)(effect);
    };

    const notAppliedVersion = yield* readNotAppliedInstallVersion;
    yield* Ref.set(notAppliedVersionRef, notAppliedVersion);
    if (Option.isSome(notAppliedVersion)) {
      yield* logUpdaterWarning("the last update install did not apply", {
        version: environment.appVersion,
        targetVersion: notAppliedVersion.value,
      });
    }
    // This launch is the relaunch an install promised, or a recovery from one that died.
    yield* removeInstallMarkers;

    if (config.mockUpdates) {
      yield* electronUpdater.setFeedURL({
        provider: "generic",
        url: `http://localhost:${config.mockUpdateServerPort}`,
      });
    }

    const settings = yield* desktopSettings.get;
    const disabledReason = yield* resolveDisabledReason;
    yield* setState(yield* baseUpdateState(settings.updateChannel, disabledReason));
    if (Option.isSome(disabledReason)) return;
    yield* Ref.set(updaterConfiguredRef, true);

    yield* electronUpdater.setAutoDownload(false);
    yield* electronUpdater.setAutoInstallOnAppQuit(false);
    yield* applyUpdaterChannel(settings.updateChannel);

    yield* electronUpdater.on("checking-for-update", () => {
      runEffect(logUpdaterInfo("looking for updates"));
    });
    yield* electronUpdater.on("update-available", (info) => {
      runEffect(handleUpdateAvailable(info));
    });
    yield* electronUpdater.on("update-not-available", () => {
      runEffect(handleUpdateNotAvailable);
    });
    yield* electronUpdater.on("error", (error) => {
      runEffect(handleUpdaterError(error));
    });
    yield* electronUpdater.on("download-progress", (progress) => {
      runEffect(handleDownloadProgress(progress));
    });
    yield* electronUpdater.on("update-downloaded", (info) => {
      runEffect(handleUpdateDownloaded(info));
    });

    yield* startUpdatePollers;
  }).pipe(Effect.withSpan("DesktopUpdates.configure"));

  const setChannel = Effect.fn("DesktopUpdates.setChannel")(function* (
    nextChannel: DesktopUpdateChannelValue,
  ) {
    const activeAction = yield* Ref.modify(
      activeActionRef,
      (active): readonly [Option.Option<UpdateAction>, Option.Option<UpdateAction>] =>
        Option.isSome(active) ? [active, active] : [Option.none(), Option.some("channel")],
    );
    if (Option.isSome(activeAction)) {
      return yield* new DesktopUpdateActionInProgressError({
        action: activeAction.value,
        requestedChannel: nextChannel,
      });
    }
    return yield* Effect.gen(function* () {
      const state = yield* Ref.get(updateStateRef);
      if (nextChannel === state.channel) return state;
      yield* desktopSettings
        .setUpdateChannel(nextChannel)
        .pipe(
          Effect.mapError(
            (cause) => new DesktopUpdateChannelPersistenceError({ channel: nextChannel, cause }),
          ),
        );
      const disabledReason = yield* resolveDisabledReason;
      yield* setState(yield* baseUpdateState(nextChannel, disabledReason));
      if (Option.isNone(disabledReason) && (yield* Ref.get(updaterConfiguredRef))) {
        yield* applyUpdaterChannel(nextChannel);
        yield* runCheck("channel-change");
      }
      return yield* Ref.get(updateStateRef);
    }).pipe(Effect.ensuring(finishAction("channel")));
  });

  return DesktopUpdates.of({
    getState: Ref.get(updateStateRef),
    configure,
    setChannel,
    check: Effect.fn("DesktopUpdates.check")(function* (reason: string) {
      yield* checkForUpdates(reason);
      return yield* Ref.get(updateStateRef);
    }),
    download: downloadAvailableUpdate().pipe(Effect.andThen(Ref.get(updateStateRef))),
    install: install.pipe(Effect.andThen(Ref.get(updateStateRef))),
  });
});

export const layer = Layer.effect(DesktopUpdates, make);
