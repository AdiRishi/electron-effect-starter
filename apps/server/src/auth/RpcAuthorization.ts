import {
  EnvironmentAuthorizationError,
  RpcScopeAuthorization,
  WS_METHODS,
  type AuthScope,
  type AuthScopes,
  type WsRpcMethod,
} from "@starter/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/** Every RPC method declares its scope here, so a new method cannot ship unauthorized. */
export const RPC_REQUIRED_SCOPES = {
  [WS_METHODS.serverProbe]: "app:read",
  [WS_METHODS.serverGetConfig]: "app:read",
  [WS_METHODS.subscribeServerConfig]: "app:read",
  [WS_METHODS.subscribeServerLifecycle]: "app:read",
  [WS_METHODS.subscribeAuthAccess]: "auth:manage",
  [WS_METHODS.notesList]: "app:read",
  [WS_METHODS.notesSubscribe]: "app:read",
  [WS_METHODS.notesCreate]: "app:write",
  [WS_METHODS.notesUpdate]: "app:write",
  [WS_METHODS.notesDelete]: "app:write",
} as const satisfies Readonly<Record<WsRpcMethod, AuthScope>>;

const requiredScopes: ReadonlyMap<string, AuthScope> = new Map(Object.entries(RPC_REQUIRED_SCOPES));

export const rpcAuthorizationError = (requiredScope: AuthScope) =>
  new EnvironmentAuthorizationError({
    message: `This client is missing the ${requiredScope} scope.`,
    requiredScope,
  });

/** Authorizes each RPC call against the scopes of the session that opened the socket. */
export const layer = (scopes: AuthScopes) =>
  Layer.succeed(RpcScopeAuthorization)((effect, { rpc }) => {
    const requiredScope = requiredScopes.get(rpc._tag);
    if (requiredScope === undefined) {
      return Effect.die(`RPC method ${rpc._tag} has no declared authorization scope.`);
    }
    return scopes.includes(requiredScope)
      ? effect
      : Effect.fail(rpcAuthorizationError(requiredScope));
  });
