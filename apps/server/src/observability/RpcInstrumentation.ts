import { WS_METHODS, type WsRpcMethod } from "@starter/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";

// Trace queries and dashboards depend on these labels, including deviations from method prefixes.
const RPC_AGGREGATES = {
  [WS_METHODS.serverProbe]: "server",
  [WS_METHODS.subscribeServerConfig]: "server",
  [WS_METHODS.subscribeAuthAccess]: "auth",
  [WS_METHODS.notesList]: "notes",
  [WS_METHODS.notesCreate]: "notes",
  [WS_METHODS.notesUpdate]: "notes",
  [WS_METHODS.notesDelete]: "notes",
  [WS_METHODS.notesSubscribe]: "notes",
} as const satisfies Readonly<Record<WsRpcMethod, string>>;

const RPC_SPAN_PREFIX = "ws.rpc";
const DEFAULT_RPC_SPAN_ATTRIBUTES = {
  "rpc.transport": "websocket",
  "rpc.system": "effect-rpc",
} as const;

/** Add after RpcScopeAuthorization to wrap authorization and record rejected calls. */
export class RpcInstrumentation extends RpcMiddleware.Service<RpcInstrumentation>()(
  "@starter/server/observability/RpcInstrumentation",
) {}

export const rpcInstrumentationLayer = Layer.succeed(RpcInstrumentation)((effect, { rpc }) => {
  const method = rpc._tag;
  // The ambient span is the socket's `GET /ws` request, open for the whole connection. Parenting
  // every call to it grows one trace past the collector's per-trace limit, which then drops it.
  return Effect.currentParentSpan.pipe(
    Effect.option,
    Effect.flatMap((connection) =>
      effect.pipe(
        Effect.withSpan(`${RPC_SPAN_PREFIX}.${method}`, {
          root: true,
          links: Option.match(connection, {
            onNone: () => [],
            onSome: (span) => [{ span, attributes: {} }],
          }),
          attributes: {
            ...DEFAULT_RPC_SPAN_ATTRIBUTES,
            "rpc.method": method,
            "rpc.aggregate": RPC_AGGREGATES[method as WsRpcMethod],
          },
        }),
      ),
    ),
  );
});
