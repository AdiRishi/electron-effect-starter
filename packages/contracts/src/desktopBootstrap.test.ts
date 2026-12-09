import { describe, expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { DesktopBackendBootstrap, DesktopServerRuntimeState } from "./desktopBootstrap.ts";

const decodeBootstrap = Schema.decodeUnknownExit(Schema.fromJsonString(DesktopBackendBootstrap));
const RuntimeStateJson = Schema.fromJsonString(DesktopServerRuntimeState);
const encodeRuntimeState = Schema.encodeSync(RuntimeStateJson);
const decodeRuntimeState = Schema.decodeUnknownSync(RuntimeStateJson);

const bootstrap = {
  port: 4310,
  host: "127.0.0.1",
  desktopBootstrapToken: "token",
  desktopBootstrapSecret: "secret",
  desktopReadinessSecret: "readiness",
  stateDir: "/home/user/.starter",
};

describe("DesktopBackendBootstrap", () => {
  it("decodes a launch without a control channel or dev URL", () => {
    expect(decodeBootstrap(JSON.stringify(bootstrap))).toEqual(Exit.succeed(bootstrap));
  });

  it("rejects a port outside the TCP range and a non-positive control fd", () => {
    expect(Exit.isFailure(decodeBootstrap(JSON.stringify({ ...bootstrap, port: 0 })))).toBe(true);
    expect(Exit.isFailure(decodeBootstrap(JSON.stringify({ ...bootstrap, port: 65536 })))).toBe(
      true,
    );
    expect(Exit.isFailure(decodeBootstrap(JSON.stringify({ ...bootstrap, controlFd: 0 })))).toBe(
      true,
    );
  });

  it.each(["desktopBootstrapToken", "desktopBootstrapSecret", "desktopReadinessSecret"] as const)(
    "rejects an empty or blank %s",
    (field) => {
      for (const value of ["", "   "]) {
        expect(
          Exit.isFailure(decodeBootstrap(JSON.stringify({ ...bootstrap, [field]: value }))),
        ).toBe(true);
      }
    },
  );
});

describe("DesktopServerRuntimeState", () => {
  it("reads back the state file a server wrote", () => {
    const state = {
      version: 1,
      pid: 4242,
      host: "127.0.0.1",
      port: 4310,
      origin: "http://127.0.0.1:4310",
      startedAt: "2026-12-09T00:00:00.000Z",
      serverVersion: "0.1.0",
    } as const;
    expect(decodeRuntimeState(encodeRuntimeState(state))).toEqual(state);
  });
});
