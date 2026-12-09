import { RegistryContext } from "@effect/atom-react";
import type { DesktopUpdateState } from "@starter/contracts";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, onTestFinished } from "vitest";

import { FakeDesktopBridge, IDLE_UPDATE_STATE } from "../../test/desktopBridge.ts";
import { render } from "../../test/render.tsx";
import { UpdateBanner } from "./UpdateBanner.tsx";

const AVAILABLE: DesktopUpdateState = {
  ...IDLE_UPDATE_STATE,
  status: "available",
  availableVersion: "1.2.0",
  checkedAt: "2026-03-01T09:00:00.000Z",
};

function renderBanner() {
  const registry = AtomRegistry.make();
  onTestFinished(() => registry.dispose());
  return render(
    <RegistryContext value={registry}>
      <UpdateBanner />
    </RegistryContext>,
  );
}

describe("UpdateBanner", () => {
  it("offers an available version and shows the download's progress", async () => {
    using main = new FakeDesktopBridge({}, AVAILABLE);
    await using screen = await renderBanner();

    await expect.element(screen.getByText("Version 1.2.0 is available.")).toBeVisible();
    main.pushUpdateState({ status: "downloading", downloadPercent: 41.6 });

    await expect.element(screen.getByText("Downloading version 1.2.0 (42%)")).toBeVisible();
    await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
  });

  it("asks the main process to download, then to restart into the update", async () => {
    using main = new FakeDesktopBridge(
      {
        downloadUpdate: async () =>
          main.pushUpdateState({
            status: "downloaded",
            downloadedVersion: "1.2.0",
            downloadPercent: 100,
            canRetry: true,
          }),
        installUpdate: async () => main.pushUpdateState({ status: "idle" }),
      },
      AVAILABLE,
    );
    await using screen = await renderBanner();

    await screen.getByRole("button", { name: "Download update" }).click();
    await expect.element(screen.getByText("Version 1.2.0 is ready to install.")).toBeVisible();

    await screen.getByRole("button", { name: "Restart to update" }).click();
    await expect.element(screen.getByRole("status")).not.toBeInTheDocument();
  });

  it("shows why a download failed and keeps it available", async () => {
    using _main = new FakeDesktopBridge(
      {},
      {
        ...AVAILABLE,
        message: "The download was interrupted.",
        errorContext: "download",
        canRetry: true,
      },
    );
    await using screen = await renderBanner();

    await expect
      .element(screen.getByText("Version 1.2.0 is available. The download was interrupted."))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Download update" })).toBeVisible();
  });

  it("names a failed check and checks again on retry", async () => {
    using main = new FakeDesktopBridge(
      { checkForUpdates: async () => main.pushUpdateState({ status: "up-to-date" }) },
      { ...IDLE_UPDATE_STATE, status: "error", errorContext: "check", canRetry: true },
    );
    await using screen = await renderBanner();

    await expect.element(screen.getByText("Could not check for updates.")).toBeVisible();
    await screen.getByRole("button", { name: "Retry" }).click();

    await expect.element(screen.getByRole("status")).not.toBeInTheDocument();
  });

  it("shows the updater's message without a retry when it cannot retry", async () => {
    using _main = new FakeDesktopBridge(
      {},
      { ...IDLE_UPDATE_STATE, status: "error", message: "Updates are blocked by policy." },
    );
    await using screen = await renderBanner();

    await expect.element(screen.getByText("Updates are blocked by policy.")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });

  it("reports a bridge call that fails", async () => {
    using _main = new FakeDesktopBridge(
      { downloadUpdate: () => Promise.reject(new Error("The main process is not answering.")) },
      AVAILABLE,
    );
    await using screen = await renderBanner();

    await screen.getByRole("button", { name: "Download update" }).click();

    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("The main process is not answering.");
  });
});
