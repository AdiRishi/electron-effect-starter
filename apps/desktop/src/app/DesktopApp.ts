import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as DesktopBackendConfiguration from "../backend/DesktopBackendConfiguration.ts";
import * as DesktopBackendManager from "../backend/DesktopBackendManager.ts";
import * as DesktopHomeOwner from "../backend/DesktopHomeOwner.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import { installDesktopIpcHandlers } from "../ipc/DesktopIpcHandlers.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import * as DesktopApplicationMenu from "../window/DesktopApplicationMenu.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopAppIdentity from "./DesktopAppIdentity.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";
import * as DesktopObservability from "./DesktopObservability.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopSingleInstance from "./DesktopSingleInstance.ts";
import * as DesktopStartupRecovery from "./DesktopStartupRecovery.ts";
import * as DesktopState from "./DesktopState.ts";

const makeDesktopRunId = SecureRandom.SecureRandom.pipe(
  Effect.flatMap((random) => random.uuidV4()),
  Effect.map((value) => value.replaceAll("-", "").slice(0, 12)),
);

const { logInfo: logBootstrapInfo, logWarning: logBootstrapWarning } =
  DesktopObservability.makeComponentLogger("desktop-bootstrap");

const { logInfo: logStartupInfo, logError: logStartupError } =
  DesktopObservability.makeComponentLogger("desktop-startup");

const handleFatalStartupError = Effect.fn("desktop.startup.handleFatalStartupError")(function* (
  stage: string,
  detail: string,
) {
  const shutdown = yield* DesktopShutdown.DesktopShutdown;
  const state = yield* DesktopState.DesktopState;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  yield* logStartupError("fatal startup error", { stage, detail });
  const wasQuitting = yield* Ref.getAndSet(state.quitting, true);
  if (!wasQuitting) {
    yield* electronDialog.showErrorBox(
      `${environment.displayName} failed to start`,
      `Stage: ${stage}\n${detail}`,
    );
  }
  yield* shutdown.request;
  yield* electronApp.quit;
});

const fatalStartupCause = <E>(stage: string, cause: Cause.Cause<E>) =>
  handleFatalStartupError(stage, Cause.pretty(cause)).pipe(Effect.andThen(Effect.failCause(cause)));

/** Returns whether the backend was started, so the caller knows whether a window can follow. */
const startLocalBackend = Effect.gen(function* () {
  const state = yield* DesktopState.DesktopState;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronProtocol = yield* ElectronProtocol.ElectronProtocol;
  const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
  const backend = yield* DesktopBackendManager.DesktopBackendManager;
  yield* logBootstrapInfo("bootstrap start");

  const scheme = ElectronProtocol.getDesktopScheme(environment.isDevelopment);
  yield* electronProtocol.registerDesktopProtocol(
    Option.match(environment.devServerUrl, {
      onSome: (targetOrigin) => ({ scheme, targetOrigin }),
      onNone: () => ({ scheme, assetDirectory: environment.clientAssetsDir }),
    }),
  );
  yield* installDesktopIpcHandlers();
  yield* logBootstrapInfo("bootstrap ipc handlers registered");

  yield* DesktopBackendManager.recoverLocalBackend;
  // A backend started while another server holds the state directory lock can only exit with code 78.
  if (!(yield* DesktopHomeOwner.awaitHomeOwnershipRelease())) {
    const owner = yield* DesktopHomeOwner.readLiveHomeOwner();
    yield* logBootstrapWarning("bootstrap found another server owning the state directory", {
      owner: Option.getOrNull(owner),
    });
    yield* (yield* ElectronDialog.ElectronDialog).showErrorBox(
      "This data directory is in use",
      DesktopHomeOwner.homeOwnedMessage(owner),
    );
    yield* (yield* ElectronApp.ElectronApp).quit;
    return false;
  }

  const portSelection = yield* configuration.port;
  yield* logBootstrapInfo(
    portSelection.selectedByScan
      ? "selected backend port via sequential scan"
      : "using configured backend port",
    { port: portSelection.port },
  );

  if (yield* Ref.get(state.quitting)) return false;
  yield* backend.start;
  yield* Ref.set(state.backendStarted, true);
  yield* logBootstrapInfo("bootstrap backend start requested");
  // The renderer asks for this session first; minting it at readiness saves a round trip.
  yield* Effect.forkScoped(
    (yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth)
      .getBearerSession()
      .pipe(Effect.ignore),
  );
  return true;
}).pipe(Effect.withSpan("desktop.startLocalBackend"));

const startup = Effect.gen(function* () {
  const appIdentity = yield* DesktopAppIdentity.DesktopAppIdentity;
  const applicationMenu = yield* DesktopApplicationMenu.DesktopApplicationMenu;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronTheme = yield* ElectronTheme.ElectronTheme;
  const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
  const singleInstance = yield* DesktopSingleInstance.DesktopSingleInstance;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const updates = yield* DesktopUpdates.DesktopUpdates;
  const state = yield* DesktopState.DesktopState;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;

  yield* logStartupInfo("runtime logging configured", { logDir: environment.logDir });
  yield* desktopSettings.load;
  const settings = yield* desktopSettings.get;
  yield* electronTheme
    .setSource(settings.themePreference)
    .pipe(
      Effect.catch((error) =>
        logStartupError("could not apply the saved theme", { error: error.message }),
      ),
    );

  yield* appIdentity.configure;
  yield* lifecycle.register;

  yield* electronApp.whenReady.pipe(
    Effect.withSpan("desktop.electron.whenReady"),
    Effect.catchCause((cause) => fatalStartupCause("whenReady", cause)),
  );
  yield* logStartupInfo("app ready");
  yield* appIdentity.configure;
  yield* singleInstance.configure;
  yield* updates.configure;
  yield* DesktopStartupRecovery.listen;

  const backendStarted = yield* startLocalBackend.pipe(
    Effect.catchCause((cause) => fatalStartupCause("backend", cause)),
  );
  yield* applicationMenu.configure;
  if (!backendStarted || (yield* Ref.get(state.quitting))) return;

  // A packaged renderer loads from bundled assets and waits for the backend over IPC. In
  // development the initial window waits for backend readiness, while activate can open it sooner.
  if (!environment.isDevelopment) {
    yield* desktopWindow.ensureMain.pipe(
      Effect.catchCause((cause) => fatalStartupCause("window", cause)),
    );
  }
}).pipe(Effect.withSpan("desktop.startup"));

export const program = Effect.scoped(
  Effect.gen(function* () {
    const runId = yield* makeDesktopRunId;
    yield* Effect.annotateLogsScoped({ scope: "desktop", runId });
    yield* Effect.annotateCurrentSpan({ scope: "desktop", runId });

    const shutdown = yield* DesktopShutdown.DesktopShutdown;
    const backend = yield* DesktopBackendManager.DesktopBackendManager;

    yield* Effect.addFinalizer(() =>
      // Quit can outrun layer finalizers, so stop the backend here to deliver SIGTERM before OS teardown.
      backend
        .stop({ timeout: DesktopBackendConfiguration.BACKEND_QUIT_STOP_TIMEOUT })
        .pipe(Effect.ensuring(shutdown.markComplete), Effect.withSpan("desktop.app.shutdown")),
    );

    yield* startup;
    yield* shutdown.awaitRequest;
  }),
).pipe(Effect.withSpan("desktop.app"));
