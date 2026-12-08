/* oxlint-disable starter/no-global-process-runtime -- Runs in the packaged engine before an Effect runtime exists. */
// @effect-diagnostics nodeBuiltinImport:off - runs before any Effect runtime exists.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeV8 from "node:v8";
import * as NodeZlib from "node:zlib";

const PREPARED_CACHE_DIRECTORY = "server-compile-cache";
const PREPARED_MODULE_PATTERN = /^(app|server)\.asar\/apps\/server\/dist\/[^/\\]+\.mjs$/;
const CACHE_FILE_PATTERN = /^[a-f0-9]{8}$/;

export const runtimeIdentity = () =>
  [
    process.versions.electron,
    process.version,
    process.platform,
    process.arch,
    NodeV8.cachedDataVersionTag(),
  ].join("-");

// Node 24's portable key is CRC32 of the one-byte ESM type followed by the relative filename.
// Generation verifies this against files produced by the packaged engine before shipping them.
export const cacheKey = (active: string, filename: string) =>
  NodeZlib.crc32(NodePath.relative(active, filename), NodeZlib.crc32(Buffer.from([1])))
    .toString(16)
    .padStart(8, "0");

interface PreparedManifestEntry {
  readonly module: string;
  readonly file: string;
}

function readPreparedManifest(prepared: string, runtime: string): PreparedManifestEntry[] | null {
  const manifest: unknown = JSON.parse(
    NodeFS.readFileSync(NodePath.join(prepared, "manifest.json"), "utf8"),
  );
  if (
    typeof manifest !== "object" ||
    manifest === null ||
    !("format" in manifest) ||
    manifest.format !== 1 ||
    !("runtime" in manifest) ||
    manifest.runtime !== runtime ||
    !("entries" in manifest) ||
    !Array.isArray(manifest.entries) ||
    manifest.entries.length === 0
  ) {
    return null;
  }
  const entries: PreparedManifestEntry[] = [];
  for (const entry of manifest.entries as ReadonlyArray<unknown>) {
    if (
      typeof entry !== "object" ||
      entry === null ||
      !("module" in entry) ||
      !("file" in entry) ||
      typeof entry.module !== "string" ||
      typeof entry.file !== "string" ||
      !CACHE_FILE_PATTERN.test(entry.file) ||
      !PREPARED_MODULE_PATTERN.test(entry.module)
    ) {
      return null;
    }
    entries.push({ module: entry.module, file: entry.file });
  }
  return entries;
}

export function seedPreparedCache(prepared: string, active: string, runtime: string): boolean {
  try {
    const entries = readPreparedManifest(prepared, runtime);
    if (entries === null) return false;
    for (const entry of entries) {
      const source = NodePath.join(prepared, entry.file);
      const destination = NodePath.join(
        active,
        cacheKey(active, NodePath.join(NodePath.dirname(prepared), entry.module)),
      );
      try {
        // Node replaces cache files atomically. A directory link would allow writes into signed resources.
        if (process.platform === "win32") NodeFS.linkSync(source, destination);
        else NodeFS.symlinkSync(source, destination);
      } catch {}
      if (!NodeFS.existsSync(destination)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function removeAbandonedAppImageCaches(serverCacheRoot: string): void {
  try {
    for (const candidate of NodeFS.readdirSync(serverCacheRoot, { withFileTypes: true })) {
      if (!candidate.isDirectory() || !candidate.name.startsWith("appimage-")) continue;
      const abandoned = NodePath.join(serverCacheRoot, candidate.name);
      let hasStaleLink = false;
      // Node nests files under an engine directory and can replace links with regular files.
      const removable = NodeFS.readdirSync(abandoned, { withFileTypes: true }).every(
        (engine) =>
          engine.isDirectory() &&
          NodeFS.readdirSync(NodePath.join(abandoned, engine.name), {
            withFileTypes: true,
          }).every((file) => {
            if (!CACHE_FILE_PATTERN.test(file.name)) return false;
            if (!file.isSymbolicLink()) return file.isFile();
            const target = NodeFS.readlinkSync(NodePath.join(abandoned, engine.name, file.name));
            const mount = target.match(/^(.*[\\/]\.mount_[^/\\]+)[\\/]/)?.[1];
            if (
              !mount ||
              !NodePath.isAbsolute(target) ||
              NodePath.basename(NodePath.dirname(target)) !== PREPARED_CACHE_DIRECTORY ||
              !CACHE_FILE_PATTERN.test(NodePath.basename(target))
            ) {
              return false;
            }
            if (NodeFS.lstatSync(mount, { throwIfNoEntry: false })) return false;
            hasStaleLink = true;
            return true;
          }),
      );
      if (removable && hasStaleLink) NodeFS.rmSync(abandoned, { recursive: true, force: true });
    }
  } catch {
    // Concurrent removal or restricted permissions must not prevent enabling this launch's cache.
  }
}

export function enablePreparedServerCache(entry: string, cacheRoot: string): boolean {
  try {
    const archive = entry.match(/^(.*[\\/](?:app|server)\.asar)[\\/]/)?.[1];
    if (!archive) return false;
    const resources = NodeFS.realpathSync(NodePath.dirname(archive));
    const prepared = NodePath.join(resources, PREPARED_CACHE_DIRECTORY);
    const isAppImage = Boolean(process.env.APPIMAGE);
    if (isAppImage && !NodeFS.existsSync(NodePath.join(prepared, "manifest.json"))) return false;
    const serverCacheRoot = NodePath.join(cacheRoot, "server");
    NodeFS.mkdirSync(serverCacheRoot, { recursive: true });
    if (isAppImage) removeAbandonedAppImageCaches(serverCacheRoot);
    // Keep different installations and builds apart without reading their source files.
    const directory = isAppImage
      ? NodeFS.mkdtempSync(NodePath.join(serverCacheRoot, "appimage-"))
      : NodePath.join(serverCacheRoot, NodeZlib.crc32(resources).toString(16));
    if (isAppImage) {
      // Each mount has different module paths, so this launch's links are discarded on exit.
      process.once("exit", () => {
        try {
          NodeFS.rmSync(directory, { recursive: true, force: true });
        } catch {}
      });
    }
    const result = NodeModule.enableCompileCache({ directory, portable: true });
    const active = NodeModule.getCompileCacheDir();
    if (result.status !== NodeModule.constants.compileCacheStatus.ENABLED || !active) return false;
    seedPreparedCache(prepared, active, runtimeIdentity());
    return true;
  } catch {
    return false;
  }
}

/**
 * Loads the packaged server bundle under the packaged engine and records its compile cache in
 * `<resources>/server-compile-cache`. The server prints its version and exits, so this must run
 * in a dedicated process.
 */
export async function generatePreparedServerCache(resourcesInput: string): Promise<void> {
  const resources = NodeFS.realpathSync(resourcesInput);
  const prepared = NodePath.join(resources, PREPARED_CACHE_DIRECTORY);
  const archive = NodeFS.existsSync(NodePath.join(resources, "server.asar"))
    ? "server.asar"
    : "app.asar";
  const dist = NodePath.join(resources, archive, "apps/server/dist");
  const entry = NodePath.join(dist, "bin.mjs");
  if (!NodeFS.existsSync(entry)) throw new Error(`Missing bundled server entry at ${entry}`);
  NodeFS.mkdirSync(prepared, { recursive: true });
  const result = NodeModule.enableCompileCache({ directory: prepared, portable: true });
  if (result.status !== NodeModule.constants.compileCacheStatus.ENABLED) {
    throw new Error("Cannot enable the release compile cache");
  }

  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    NodeModule.flushCompileCache();
    const active = NodeModule.getCompileCacheDir();
    if (!active) throw new Error("The release compile cache is not active");
    const entries = NodeFS.readdirSync(dist)
      .filter((file) => file.endsWith(".mjs"))
      .flatMap((file) => {
        const key = cacheKey(active, NodePath.join(dist, file));
        if (!NodeFS.existsSync(NodePath.join(active, key))) return [];
        NodeFS.copyFileSync(NodePath.join(active, key), NodePath.join(prepared, key));
        return [{ module: `${archive}/apps/server/dist/${file}`, file: key }];
      });
    if (!entries.some((candidate) => candidate.module.endsWith("/bin.mjs"))) {
      throw new Error("Packaged engine cache key format is unsupported");
    }
    NodeFS.writeFileSync(
      NodePath.join(prepared, "manifest.json"),
      JSON.stringify({ format: 1, runtime: runtimeIdentity(), entries }),
    );
    NodeFS.rmSync(active, { recursive: true, force: true });
  };

  process.once("exit", finish);
  process.argv = [process.argv[0] ?? process.execPath, entry, "--version"];
  await import(NodeURL.pathToFileURL(entry).href);
  finish();
}
