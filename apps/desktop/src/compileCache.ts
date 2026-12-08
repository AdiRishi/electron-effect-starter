/* oxlint-disable starter/no-global-process-runtime -- Loads before any Effect runtime exists. */
// @effect-diagnostics nodeBuiltinImport:off - loads before any Effect runtime exists.
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { enablePreparedServerCache } from "./compileCacheCore.ts";

// Linux /tmp is shared; macOS and Windows temp dirs are per user. AppImage mounts change paths
// on each launch, so Node's path-keyed cache would miss and accumulate copies.
try {
  const runAsNode = process.env.ELECTRON_RUN_AS_NODE === "1";
  if (!process.env.APPIMAGE || runAsNode) {
    const cacheRoot =
      process.platform === "linux"
        ? process.env.XDG_CACHE_HOME || NodePath.join(NodeOS.homedir(), ".cache")
        : NodeOS.tmpdir();
    const directory = NodePath.join(cacheRoot, "electron-effect-starter", "compile-cache");
    const prepared = runAsNode && enablePreparedServerCache(process.argv[1] ?? "", directory);
    if (!prepared && !process.env.APPIMAGE) {
      NodeModule.enableCompileCache(directory);
    }
  }
} catch {}
