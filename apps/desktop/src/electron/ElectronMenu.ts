import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as Electron from "electron";

export interface ElectronMenuPopupInput {
  readonly window: Electron.BrowserWindow;
  readonly template: ReadonlyArray<Electron.MenuItemConstructorOptions>;
  readonly frame?: Electron.WebFrameMain;
}

export class ElectronMenuOperationError extends Schema.TaggedError<
  ElectronMenuOperationError,
  { readonly brand: unique symbol }
>()("ElectronMenuOperationError", {
  operation: Schema.Literals(["set-application-menu", "popup-template"]),
  itemCount: Schema.Number,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Electron menu operation ${this.operation} failed with ${this.itemCount} items.`;
  }
}

export class ElectronMenu extends Context.Service<
  ElectronMenu,
  {
    readonly setApplicationMenu: (
      template: ReadonlyArray<Electron.MenuItemConstructorOptions>,
    ) => Effect.Effect<void>;
    readonly popupTemplate: (input: ElectronMenuPopupInput) => Effect.Effect<void>;
  }
>()("@starter/desktop/electron/ElectronMenu") {}

const make = ElectronMenu.of({
  setApplicationMenu: Effect.fn("ElectronMenu.setApplicationMenu")(function (template) {
    return Effect.try({
      try: () => Electron.Menu.setApplicationMenu(Electron.Menu.buildFromTemplate([...template])),
      catch: (cause) =>
        new ElectronMenuOperationError({
          operation: "set-application-menu",
          itemCount: template.length,
          cause,
        }),
    }).pipe(Effect.orDie);
  }),
  popupTemplate: Effect.fn("ElectronMenu.popupTemplate")(function (input) {
    if (input.template.length === 0) return Effect.void;
    return Effect.try({
      try: () =>
        Electron.Menu.buildFromTemplate([...input.template]).popup({
          window: input.window,
          ...(input.frame ? { frame: input.frame } : {}),
        }),
      catch: (cause) =>
        new ElectronMenuOperationError({
          operation: "popup-template",
          itemCount: input.template.length,
          cause,
        }),
    }).pipe(Effect.orDie);
  }),
});

export const layer = Layer.succeed(ElectronMenu, make);
