import * as Layer from "effect/Layer";

import * as EnvironmentRpc from "../rpc/client.ts";
import * as RpcSession from "../rpc/session.ts";
import * as ConnectionDriver from "./driver.ts";
import type { PrimaryConnectionTarget } from "./model.ts";
import * as ConnectionResolver from "./resolver.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";

export type ConnectionLayerOptions = EnvironmentSupervisor.EnvironmentSupervisorOptions &
  RpcSession.RpcSessionOptions;

/**
 * The supervisor and RPC client for the primary environment. The host provides
 * `Connectivity`, `ConnectionWakeups`, `HttpClient`, and `Socket.WebSocketConstructor`,
 * and the desktop renderer also provides `PrimaryEnvironmentAuth`.
 */
export const layer = (target: PrimaryConnectionTarget, options: ConnectionLayerOptions = {}) => {
  const layerDriver = ConnectionDriver.layer.pipe(
    Layer.provide(Layer.mergeAll(ConnectionResolver.layer, RpcSession.layer(options))),
  );
  const layerSupervisor = EnvironmentSupervisor.layer(target, options).pipe(
    Layer.provide(layerDriver),
  );
  return EnvironmentRpc.layer.pipe(Layer.provideMerge(layerSupervisor));
};
