// @effect-diagnostics nodeBuiltinImport:off -- Runs before the CLI's Effect runtime loads.
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export function enableCliCompileCache(): void {
  try {
    const cacheRoot =
      process.env.XDG_CACHE_HOME ||
      // oxlint-disable-next-line starter/no-global-process-runtime -- Runs before the CLI's Effect runtime loads.
      (process.platform === "linux" ? NodePath.join(NodeOS.homedir(), ".cache") : NodeOS.tmpdir());
    // AppImage paths change on each launch, so a cache would only grow.
    if (process.env.APPIMAGE) return;
    NodeModule.enableCompileCache(
      NodePath.join(cacheRoot, "electron-effect-starter", "compile-cache"),
    );
  } catch {}
}

class CompileCacheFlushError extends Schema.TaggedError<
  CompileCacheFlushError,
  { readonly brand: unique symbol }
>()("CompileCacheFlushError", { cause: Schema.Defect() }) {
  override get message(): string {
    return "Could not flush the module compile cache.";
  }
}

// Windows force-kills on quit; persist the cache after startup.
export const flushCompileCache = Effect.try({
  try: () => {
    if (!Reflect.get(globalThis, Symbol.for("starter.preparedServerCache"))) {
      NodeModule.flushCompileCache();
    }
  },
  catch: (cause) => new CompileCacheFlushError({ cause }),
}).pipe(Effect.ignore);
