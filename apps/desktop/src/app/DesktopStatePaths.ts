import * as Option from "effect/Option";

export type JoinPath = (first: string, ...segments: string[]) => string;

export const DEFAULT_BASE_DIR_NAME = ".electron-effect-starter";

function normalizeConfiguredBaseDir(home: Option.Option<string>): Option.Option<string> {
  return Option.filter(
    Option.map(home, (value) => value.trim()),
    (value) => value.length > 0,
  );
}

export function resolveDesktopBaseDir(input: {
  readonly homeDirectory: string;
  readonly joinPath: JoinPath;
  readonly starterHome: Option.Option<string>;
}): string {
  return Option.getOrElse(normalizeConfiguredBaseDir(input.starterHome), () =>
    input.joinPath(input.homeDirectory, DEFAULT_BASE_DIR_NAME),
  );
}

export function resolveDesktopStateDir(input: {
  readonly baseDir: string;
  readonly isDevelopment: boolean;
  readonly joinPath: JoinPath;
  readonly starterHome: Option.Option<string>;
}): string {
  const useDevSubdir =
    input.isDevelopment && Option.isNone(normalizeConfiguredBaseDir(input.starterHome));
  return input.joinPath(input.baseDir, useDevSubdir ? "dev" : "userdata");
}
