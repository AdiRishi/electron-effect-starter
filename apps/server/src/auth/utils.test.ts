import { assert, describe, it } from "@effect/vitest";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import { deriveAuthClientMetadata, resolveSessionCookieName } from "./utils.ts";

const requestFrom = (peer: string, headers: Record<string, string>) =>
  HttpServerRequest.fromWeb(
    Object.assign(new Request("http://127.0.0.1:3773/api/auth/bootstrap", { headers }), {
      remoteAddress: peer,
    }),
  );

describe("deriveAuthClientMetadata", () => {
  it("records the forwarded client address of a request proxied from loopback", () => {
    const proxied = deriveAuthClientMetadata(
      requestFrom("127.0.0.1", {
        "x-forwarded-for": "100.64.0.2",
        "x-forwarded-host": "host-a.example.net",
        "x-forwarded-proto": "https",
      }),
      "web",
    );
    const direct = deriveAuthClientMetadata(
      requestFrom("192.168.1.20", { "x-forwarded-for": "100.64.0.2" }),
      "web",
    );

    assert.strictEqual(proxied.ipAddress, "100.64.0.2");
    assert.strictEqual(direct.ipAddress, "192.168.1.20");
  });
});

describe("session cookie isolation", () => {
  it("isolates loopback web servers by port and server state", () => {
    const first = resolveSessionCookieName({
      mode: "web",
      port: 5775,
      host: "127.0.0.1",
      stateDir: "/tmp/starter-agent-one",
      environmentId: "environment-one",
      development: true,
    });
    const second = resolveSessionCookieName({
      mode: "web",
      port: 5775,
      host: "127.0.0.1",
      stateDir: "/tmp/starter-agent-two",
      environmentId: "environment-two",
      development: true,
    });

    assert.match(first, /^starter_session_5775_[a-f0-9]{12}$/);
    assert.match(second, /^starter_session_5775_[a-f0-9]{12}$/);
    assert.notStrictEqual(first, second);
  });

  it("isolates remote web servers by server state", () => {
    const first = resolveSessionCookieName({
      mode: "web",
      port: 3773,
      host: "192.168.1.50",
      stateDir: "/srv/starter-one",
      environmentId: "environment-one",
      development: false,
    });
    const second = resolveSessionCookieName({
      mode: "web",
      port: 5775,
      host: "192.168.1.50",
      stateDir: "/srv/starter-two",
      environmentId: "environment-two",
      development: false,
    });

    assert.match(first, /^starter_session_[a-f0-9]{12}$/);
    assert.match(second, /^starter_session_[a-f0-9]{12}$/);
    assert.notStrictEqual(first, second);
  });
});
