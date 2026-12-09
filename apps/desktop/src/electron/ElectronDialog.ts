import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as Electron from "electron";

export class ElectronDialogShowMessageBoxError extends Schema.TaggedError<
  ElectronDialogShowMessageBoxError,
  { readonly brand: unique symbol }
>()("ElectronDialogShowMessageBoxError", {
  type: Schema.NullOr(Schema.Literals(["none", "info", "error", "question", "warning"])),
  buttonCount: Schema.Number,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    const type = this.type === null ? "untyped" : this.type;
    return `Failed to show the Electron ${type} message box with ${this.buttonCount} buttons.`;
  }
}

export class ElectronDialog extends Context.Service<
  ElectronDialog,
  {
    /** Pass `owner` to attach the box to that window so it cannot fall behind it. */
    readonly showMessageBox: (
      options: Electron.MessageBoxOptions,
      owner?: Electron.BrowserWindow,
    ) => Effect.Effect<Electron.MessageBoxReturnValue, ElectronDialogShowMessageBoxError>;
    readonly showErrorBox: (title: string, content: string) => Effect.Effect<void>;
  }
>()("@starter/desktop/electron/ElectronDialog") {}

const make = ElectronDialog.of({
  showMessageBox: Effect.fn("ElectronDialog.showMessageBox")(function (options, owner) {
    return Effect.tryPromise({
      try: () =>
        owner === undefined
          ? Electron.dialog.showMessageBox(options)
          : Electron.dialog.showMessageBox(owner, options),
      catch: (cause) =>
        new ElectronDialogShowMessageBoxError({
          type: options.type ?? null,
          buttonCount: options.buttons?.length ?? 0,
          cause,
        }),
    });
  }),
  // Electron can only fail here before `ready` on Linux, where it prints to stderr instead.
  showErrorBox: Effect.fn("ElectronDialog.showErrorBox")(function (title, content) {
    return Effect.sync(() => {
      try {
        Electron.dialog.showErrorBox(title, content);
      } catch {}
    });
  }),
});

export const layer = Layer.succeed(ElectronDialog, make);
