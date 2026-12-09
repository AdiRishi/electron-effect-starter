import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { vi } from "vitest";

vi.mock("electron", () => ({}));

import { DesktopThemePreference } from "@starter/contracts";

import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopIpc from "./DesktopIpc.ts";

const mainFrame = {};
const mainWindow = { webContents: { id: 1, mainFrame } } as unknown as Electron.BrowserWindow;

const makeFakeIpcMain = () => {
  const invoke = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
  const ipcMain: DesktopIpc.DesktopIpcMain = {
    removeHandler: (channel) => void invoke.delete(channel),
    handle: (channel, listener) => void invoke.set(channel, listener),
  };
  const callInvoke = (channel: string, event: DesktopIpc.DesktopIpcInvokeEvent, raw: unknown) => {
    const listener = invoke.get(channel);
    assert.isDefined(listener);
    return Effect.promise(() =>
      Promise.resolve(listener(event, raw)).then(
        (value) => ({ ok: true as const, value }),
        () => ({ ok: false as const }),
      ),
    );
  };
  return { ipcMain, callInvoke, isHandled: (channel: string) => invoke.has(channel) };
};

const layerMainWindow = Layer.mock(ElectronWindow.ElectronWindow, {
  main: Effect.succeedSome(mainWindow),
});

const appSender = { sender: { id: 1 }, senderFrame: mainFrame };

it.effect("answers only the main window's top frame", () =>
  Effect.gen(function* () {
    const fake = makeFakeIpcMain();
    const ipc = yield* DesktopIpc.DesktopIpc.pipe(
      Effect.provide(DesktopIpc.layer(fake.ipcMain).pipe(Layer.provide(layerMainWindow))),
    );
    yield* ipc.handle(
      DesktopIpc.makeIpcMethod({
        channel: "desktop:token",
        payload: Schema.Void,
        result: Schema.String,
        handler: () => Effect.succeed("secret"),
      }),
    );

    const senders = {
      app: appSender,
      appSubframe: { sender: { id: 1 }, senderFrame: {} },
      otherWebContents: { sender: { id: 2 }, senderFrame: mainFrame },
    };
    const results: Record<string, unknown> = {};
    for (const [name, sender] of Object.entries(senders)) {
      const invoked = yield* fake.callInvoke("desktop:token", sender, undefined);
      results[name] = invoked.ok ? invoked.value : "rejected";
    }
    assert.deepStrictEqual(results, {
      app: "secret",
      appSubframe: "rejected",
      otherWebContents: "rejected",
    });
  }).pipe(Effect.scoped),
);

it.effect("rejects an invoke payload that does not match the method schema", () =>
  Effect.gen(function* () {
    const fake = makeFakeIpcMain();
    const ipc = yield* DesktopIpc.DesktopIpc.pipe(
      Effect.provide(DesktopIpc.layerTest(fake.ipcMain)),
    );
    const received: Array<DesktopThemePreference> = [];
    yield* ipc.handle(
      DesktopIpc.makeIpcMethod({
        channel: "desktop:set-theme",
        payload: DesktopThemePreference,
        result: Schema.Void,
        handler: (theme) => Effect.sync(() => void received.push(theme)),
      }),
    );

    const rejected = yield* fake.callInvoke("desktop:set-theme", appSender, "purple");
    const accepted = yield* fake.callInvoke("desktop:set-theme", appSender, "dark");

    assert.isFalse(rejected.ok);
    assert.isTrue(accepted.ok);
    assert.deepStrictEqual(received, ["dark"]);
  }).pipe(Effect.scoped),
);

it.effect("removes its handlers when the registering scope closes", () =>
  Effect.gen(function* () {
    const fake = makeFakeIpcMain();
    const ipc = yield* DesktopIpc.DesktopIpc.pipe(
      Effect.provide(DesktopIpc.layerTest(fake.ipcMain)),
    );
    const handle = ipc.handle({
      channel: "desktop:scoped",
      handler: () => Effect.succeed("value"),
    });
    yield* handle.pipe(
      Effect.andThen(Effect.sync(() => assert.isTrue(fake.isHandled("desktop:scoped")))),
      Effect.scoped,
    );

    assert.isFalse(fake.isHandled("desktop:scoped"));
  }),
);
