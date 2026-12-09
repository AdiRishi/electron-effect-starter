import type { DesktopUpdateState } from "@starter/contracts";
import * as Atom from "effect/reactivity/Atom";

/** Null in a browser, and until the main process answers. */
export const desktopUpdateStateAtom = Atom.make((get): DesktopUpdateState | null => {
  const bridge = window.desktopBridge;
  if (bridge === undefined) return null;
  let pushed = false;
  get.addFinalizer(
    bridge.onUpdateState((state) => {
      pushed = true;
      get.setSelf(state);
    }),
  );
  // A pushed state is newer than the answer to this request. Without an answer, the
  // banner waits for the next pushed state.
  bridge.getUpdateState().then(
    (state) => {
      if (!pushed) get.setSelf(state);
    },
    () => undefined,
  );
  return null;
}).pipe(Atom.withLabel("web:desktop-update-state"));
