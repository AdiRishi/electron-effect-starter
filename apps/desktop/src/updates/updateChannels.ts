import type { DesktopUpdateChannel } from "@starter/contracts";

/** electron-updater reads `latest.yml` for the stable channel and `<channel>.yml` otherwise. */
export function updaterChannelName(channel: DesktopUpdateChannel): string {
  return channel === "prerelease" ? "prerelease" : "latest";
}

/** Prerelease feeds include stable releases; the stable feed must never offer a prerelease. */
export function allowsPrerelease(channel: DesktopUpdateChannel): boolean {
  return channel === "prerelease";
}
