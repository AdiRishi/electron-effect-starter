import packageJson from "../package.json" with { type: "json" };
import { enableCliCompileCache } from "./compileCache.ts";

export async function runCliCommand() {
  const command = process.argv[2];
  if (process.argv.length === 3 && (command === "--version" || command === "-v")) {
    // Supervisors probe the installed version; the probe needs neither socket guards nor Effect.
    process.stdout.write(`starter v${packageJson.version}\n`);
    return;
  }
  // Install the socket guards before importing code that can open connections.
  const { extendConnectionAttemptTimeout, ignoreMacosTypeOfServiceEinval } =
    await import("./outboundHttp.ts");
  ignoreMacosTypeOfServiceEinval();
  extendConnectionAttemptTimeout();
  enableCliCompileCache();
  const { runCli } = await import("./binCli.ts");
  runCli();
}
