import { handleStdioError } from "./app/stdioErrors.ts";

for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", handleStdioError);
}

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Version output must flush before Electron exits, without acquiring the runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Electron from "electron";

import * as HostProcess from "@starter/shared/HostProcess";
import * as NetService from "@starter/shared/Net";

import * as DesktopApp from "./app/DesktopApp.ts";
import * as DesktopAppIdentity from "./app/DesktopAppIdentity.ts";
import * as DesktopAssets from "./app/DesktopAssets.ts";
import * as DesktopEnvironment from "./app/DesktopEnvironment.ts";
import * as DesktopLifecycle from "./app/DesktopLifecycle.ts";
import * as DesktopObservability from "./app/DesktopObservability.ts";
import * as DesktopPreReadyFileSystem from "./app/DesktopPreReadyFileSystem.ts";
import * as DesktopPreReadyPlatform from "./app/DesktopPreReadyPlatform.ts";
import * as DesktopShutdown from "./app/DesktopShutdown.ts";
import * as DesktopSingleInstance from "./app/DesktopSingleInstance.ts";
import * as DesktopState from "./app/DesktopState.ts";
import * as DesktopBackendConfiguration from "./backend/DesktopBackendConfiguration.ts";
import * as DesktopBackendManager from "./backend/DesktopBackendManager.ts";
import * as DesktopLocalEnvironmentAuth from "./backend/DesktopLocalEnvironmentAuth.ts";
import * as ElectronApp from "./electron/ElectronApp.ts";
import * as ElectronDialog from "./electron/ElectronDialog.ts";
import * as ElectronMenu from "./electron/ElectronMenu.ts";
import * as ElectronPowerMonitor from "./electron/ElectronPowerMonitor.ts";
import * as ElectronProtocol from "./electron/ElectronProtocol.ts";
import * as ElectronShell from "./electron/ElectronShell.ts";
import * as ElectronTheme from "./electron/ElectronTheme.ts";
import * as ElectronUpdater from "./electron/ElectronUpdater.ts";
import * as ElectronWindow from "./electron/ElectronWindow.ts";
import * as DesktopIpc from "./ipc/DesktopIpc.ts";
import * as DesktopAppSettings from "./settings/DesktopAppSettings.ts";
import * as DesktopUpdates from "./updates/DesktopUpdates.ts";
import * as DesktopApplicationMenu from "./window/DesktopApplicationMenu.ts";
import * as DesktopWindow from "./window/DesktopWindow.ts";

if (process.argv.includes("--version")) {
  try {
    NodeFS.writeSync(process.stdout.fd, `${Electron.app.getVersion()}\n`);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "EPIPE") throw error;
  }
  Electron.app.exit(0);
}

const layerDesktopEnvironment = Layer.unwrap(
  Effect.gen(function* () {
    const metadata = yield* Effect.service(ElectronApp.ElectronApp).pipe(
      Effect.flatMap((app) => app.metadata),
    );
    const platform = yield* HostProcess.Platform;
    return DesktopEnvironment.layer({
      dirname: __dirname,
      homeDirectory: NodeOS.homedir(),
      platform,
      ...metadata,
    });
  }),
);

const layerElectron = Layer.mergeAll(
  ElectronApp.layer,
  ElectronDialog.layer,
  ElectronMenu.layer,
  ElectronPowerMonitor.layer,
  ElectronProtocol.layer,
  ElectronShell.layer,
  ElectronTheme.layer,
  ElectronUpdater.layer,
  ElectronWindow.layer,
  DesktopIpc.layer(Electron.ipcMain).pipe(Layer.provide(ElectronWindow.layer)),
);

// The profile lock and user data path must be settled before Electron emits ready, so this
// layer gets the synchronous FileSystem.
const layerDesktopSingleInstance = DesktopSingleInstance.layer.pipe(
  Layer.provide(DesktopPreReadyFileSystem.layer),
);

const layerDesktopFoundation = Layer.mergeAll(
  DesktopState.layer,
  DesktopShutdown.layer,
  DesktopAppSettings.layer,
  DesktopAssets.layer,
  DesktopObservability.layer,
);

const layerDesktopBackend = Layer.mergeAll(
  DesktopLocalEnvironmentAuth.layer,
  DesktopUpdates.layer,
).pipe(
  Layer.provideMerge(DesktopBackendManager.layer),
  Layer.provideMerge(DesktopBackendConfiguration.layer),
  Layer.provideMerge(DesktopWindow.layer),
);

const layerDesktopApplication = Layer.mergeAll(
  DesktopLifecycle.layer,
  DesktopApplicationMenu.layer,
  DesktopAppIdentity.layer,
).pipe(Layer.provideMerge(layerDesktopBackend), Layer.provideMerge(layerDesktopFoundation));

const layerDesktopRuntime = layerDesktopApplication.pipe(
  Layer.provideMerge(layerDesktopSingleInstance),
  Layer.provideMerge(layerDesktopEnvironment),
  Layer.provideMerge(NodeHttpClient.layerUndici),
  Layer.provideMerge(NetService.layer),
  Layer.provideMerge(layerElectron),
  Layer.provideMerge(DesktopPreReadyPlatform.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

DesktopApp.program.pipe(Effect.provide(layerDesktopRuntime), NodeRuntime.runMain);
