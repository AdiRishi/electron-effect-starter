import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";

export interface DesktopIconPaths {
  readonly ico: Option.Option<string>;
  readonly png: Option.Option<string>;
}

export class DesktopAssets extends Context.Service<
  DesktopAssets,
  {
    readonly iconPaths: DesktopIconPaths;
  }
>()("@starter/desktop/app/DesktopAssets") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;

  const resolveResourcePath = Effect.fn("desktop.assets.resolveResourcePath")(function* (
    fileName: string,
  ) {
    for (const candidate of environment.resolveResourcePathCandidates(fileName)) {
      if (yield* fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
        return Option.some(candidate);
      }
    }
    return Option.none<string>();
  });

  const [ico, png] = yield* Effect.all(
    [resolveResourcePath("icon.ico"), resolveResourcePath("icon.png")],
    { concurrency: "unbounded" },
  );
  return DesktopAssets.of({ iconPaths: { ico, png } });
});

export const layer = Layer.effect(DesktopAssets, make);
