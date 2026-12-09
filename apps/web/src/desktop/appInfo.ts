import type { DesktopBridge } from "@starter/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";

class DesktopAppInfoError extends Schema.TaggedError<
  DesktopAppInfoError,
  { readonly brand: unique symbol }
>()("DesktopAppInfoError", { cause: Schema.Defect() }) {}

export const desktopAppInfoAtom = Atom.family((bridge: DesktopBridge) =>
  Atom.make(
    Effect.tryPromise({
      try: () => bridge.getAppInfo(),
      catch: (cause) => new DesktopAppInfoError({ cause }),
    }),
  ).pipe(Atom.withLabel("web:desktop-app-info")),
);
