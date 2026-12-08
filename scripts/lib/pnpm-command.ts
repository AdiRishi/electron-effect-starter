import * as HostProcess from "@starter/shared/HostProcess";
import * as Effect from "effect/Effect";
import { CommandLine } from "effect/process";

/**
 * Runs the pnpm that launched this script, so a script started by `pnpm <name>` never depends on
 * which pnpm is on PATH. Without one, Windows needs cmd.exe to find `pnpm.cmd`.
 */
export const resolvePnpmCommand = Effect.fn("resolvePnpmCommand")(function* (
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
) {
  const pnpmPath = env.npm_execpath?.trim();
  if (pnpmPath && /pnpm/iu.test(pnpmPath)) {
    return /\.[cm]?js$/iu.test(pnpmPath)
      ? { command: yield* HostProcess.ExecutablePath, args: [pnpmPath, ...args], shell: false }
      : { command: pnpmPath, args: [...args], shell: false };
  }
  if ((yield* HostProcess.Platform) !== "win32") {
    return { command: "pnpm", args: [...args], shell: false };
  }
  return {
    command: yield* Effect.fromResult(CommandLine.join(["pnpm", ...args], { format: "windows" })),
    args: [],
    shell: true,
  };
});
