import * as Schema from "effect/Schema";
import * as RpcClientError from "effect/rpc/RpcClientError";

import { ConnectionTransientError } from "../connection/model.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";

const isRpcClientError = Schema.is(RpcClientError.RpcClientError);
const isConnectionTransientError = Schema.is(ConnectionTransientError);
const isEnvironmentRpcUnavailableError = Schema.is(EnvironmentRpcUnavailableError);

/** Whether a failure came from the connection rather than from the server's answer. */
export function isTransportError(error: unknown): boolean {
  return (
    isRpcClientError(error) ||
    isEnvironmentRpcUnavailableError(error) ||
    (isConnectionTransientError(error) &&
      (error.reason === "transport" || error.reason === "network" || error.reason === "timeout"))
  );
}

/** A sentence for a transport failure, or null for any other error, which the caller shows itself. */
export function describeTransportError(error: unknown): string | null {
  if (isConnectionTransientError(error) || isEnvironmentRpcUnavailableError(error)) {
    return isTransportError(error) ? error.message : null;
  }
  return isRpcClientError(error)
    ? "The connection to the server dropped before it answered. The request may or may not have run."
    : null;
}
