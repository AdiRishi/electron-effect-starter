import {
  EnvironmentId,
  RpcScopeAuthorization,
  type ServerConfig,
  STARTER_PROTOCOL_VERSION,
  WsRpcGroup,
} from "@starter/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcTest from "effect/rpc/RpcTest";

import { type PreparedConnection, PrimaryConnectionTarget } from "../connection/model.ts";

export const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

export const SERVER_CONFIG: ServerConfig = {
  environment: {
    environmentId: TARGET.environmentId,
    label: TARGET.label,
    platform: { os: "darwin", arch: "arm64" },
    serverVersion: "0.1.0",
    protocolVersion: STARTER_PROTOCOL_VERSION,
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie", "bearer-session-token"],
    sessionCookieName: "starter_session",
  },
  version: "0.1.0",
  startedAt: "2026-01-01T00:00:00.000Z",
};

export const preparedFor = (target: PrimaryConnectionTarget): PreparedConnection => ({
  environmentId: target.environmentId,
  label: target.label,
  httpBaseUrl: target.httpBaseUrl,
  socketUrl: `${target.wsBaseUrl}/ws?wsTicket=test`,
  bearerToken: null,
  target,
  descriptor: SERVER_CONFIG.environment,
});

type WsRpcs = RpcGroup.Rpcs<typeof WsRpcGroup>;
type WsRpcHandlers = {
  readonly [Current in WsRpcs as Current["_tag"]]: Rpc.ToHandlerFn<Current, never>;
};

const unansweredHandlers: WsRpcHandlers = {
  "server.probe": () => Effect.never,
  "server.getConfig": () => Effect.never,
  subscribeServerConfig: () => Stream.never,
  subscribeServerLifecycle: () => Stream.never,
  subscribeAuthAccess: () => Stream.never,
  "notes.list": () => Effect.never,
  "notes.create": () => Effect.never,
  "notes.update": () => Effect.never,
  "notes.delete": () => Effect.never,
  "notes.subscribe": () => Stream.never,
};

/** A protocol client served in process. Methods without a handler never answer. */
export const makeTestRpcClient = (handlers: Partial<WsRpcHandlers> = {}) =>
  RpcTest.makeClient(WsRpcGroup).pipe(
    Effect.provide(WsRpcGroup.toLayer({ ...unansweredHandlers, ...handlers })),
    Effect.provideService(RpcScopeAuthorization, (effect) => effect),
  );
