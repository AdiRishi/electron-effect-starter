// @effect-diagnostics nodeBuiltinImport:off - tests use POSIX path joining to match the Linux startup boundary.
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";

import {
  restoreEarlyLinuxDeviceScaleFactor,
  resolveLinuxDisableFeaturesSwitch,
} from "./DesktopLinuxStartup.ts";

describe("DesktopLinuxStartup", () => {
  describe("resolveLinuxDisableFeaturesSwitch", () => {
    const hyprland = { XDG_CURRENT_DESKTOP: "Hyprland", XDG_SESSION_TYPE: "wayland" };
    const releaseCommits: Record<string, string> = {
      "0.48.0": "5ee35f914f921e5696030698e74fb5566a804768",
      "0.48.1": "29e2e59fdbab8ed2cc23a20e3c6043d5decb5cdc",
      "0.50.1": "4e242d086e20b32951fdc0ebcbfb4d41b5be8dcc",
    };
    const hyprctlVersion =
      (version: string, overrides: Record<string, unknown> = {}) =>
      () =>
        JSON.stringify({
          commit: releaseCommits[version] ?? "0123456789abcdef0123456789abcdef01234567",
          version,
          dirty: false,
          tag: `v${version}`,
          flags: [],
          ...overrides,
        });
    const brokenHyprland = {
      env: hyprland,
      ozonePlatform: "wayland",
      enableFeatures: null,
      disableFeatures: null,
      readHyprctlVersionJson: hyprctlVersion("0.48.1"),
    };

    it.each(["0.48.0"])("disables the color manager on Hyprland %s", (version) => {
      assert.equal(
        resolveLinuxDisableFeaturesSwitch({
          ...brokenHyprland,
          readHyprctlVersionJson: hyprctlVersion(version),
        }),
        "WaylandWpColorManagerV1",
      );
    });
  });
});

describe("restoreEarlyLinuxDeviceScaleFactor", () => {
  it("re-adds the explicit scale when an update relaunch drops the launch arguments", () => {
    const files = new Map<string, string>();
    const launch = (switches: Map<string, string>) =>
      restoreEarlyLinuxDeviceScaleFactor({
        env: { STARTER_HOME: "/isolated" },
        homeDirectory: "/home/user",
        joinPath: NodePath.posix.join,
        commandLine: {
          hasSwitch: (name) => switches.has(name),
          getSwitchValue: (name) => switches.get(name) ?? "",
          appendSwitch: (name, value) => void switches.set(name, value),
        },
        readFileString: (path) => {
          const contents = files.get(path);
          if (contents === undefined) throw new Error("ENOENT");
          return contents;
        },
        writeFileString: (path, value) => void files.set(path, value),
      });

    launch(new Map([["force-device-scale-factor", "1.5"]]));
    assert.deepEqual([...files], [["/isolated/userdata/linux-device-scale-factor", "1.5"]]);

    const relaunched = new Map<string, string>();
    launch(relaunched);
    assert.deepEqual([...relaunched], [["force-device-scale-factor", "1.5"]]);
  });
});

describe("Linux device scale persistence failures", () => {
  const input = {
    env: { STARTER_HOME: "/isolated" },
    homeDirectory: "/home/user",
    joinPath: NodePath.posix.join,
  };

  it("keeps startup available with default scaling when saved state cannot be read", () => {
    const applied: Array<[string, string]> = [];
    restoreEarlyLinuxDeviceScaleFactor({
      ...input,
      commandLine: {
        hasSwitch: () => false,
        getSwitchValue: () => "",
        appendSwitch: (name, value) => applied.push([name, value]),
      },
      readFileString: () => {
        throw new Error("ENOENT");
      },
      writeFileString: () => {},
    });
    assert.deepEqual(applied, []);
  });
});
