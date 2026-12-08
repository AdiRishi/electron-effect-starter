import { WS_METHODS } from "@starter/contracts";
import * as Effect from "effect/Effect";
import type * as RpcServer from "effect/rpc/RpcServer";

// The server stops sending a stream's chunks once this many wait for the client's Ack.
const MAX_PENDING_CHUNKS = 8;
// One Ack round trip per chunk stalls a sync on high-latency links, so streams run ahead of Acks
// up to the window.
const COUNT_WINDOWED_STREAMS: ReadonlySet<string> = new Set([
  WS_METHODS.subscribeServerConfig,
  WS_METHODS.subscribeServerLifecycle,
  WS_METHODS.subscribeAuthAccess,
  WS_METHODS.notesSubscribe,
]);

interface Window {
  pending: number;
}

export interface OutputWindowOptions {
  /** How many chunks one client Ack acknowledges. */
  readonly ackWindow?: number;
}

/**
 * Lets streaming responses run ahead of client Acks: the server acks each chunk on the client's
 * behalf until MAX_PENDING_CHUNKS are outstanding, then waits for real Acks.
 */
export function withOutputWindow(
  protocol: RpcServer.Protocol["Service"],
  options?: OutputWindowOptions,
): RpcServer.Protocol["Service"] {
  // Keep at least two ack windows inside MAX_PENDING_CHUNKS so batching never stalls a stream.
  const ackWindow = Math.max(
    1,
    Math.min(Math.floor(options?.ackWindow ?? 1), Math.floor(MAX_PENDING_CHUNKS / 2)),
  );
  // RpcServer drops a disconnected client before its streams exit, so their Exit never reaches
  // send; departed clients are pruned when a window opens instead.
  const clients = new Map<number, Map<string, Window>>();
  let receive: Parameters<RpcServer.Protocol["Service"]["run"]>[0];
  const windowFor = (clientId: number, requestId: string) => clients.get(clientId)?.get(requestId);
  const openWindow = Effect.fnUntraced(function* (clientId: number, requestId: string) {
    const connected = yield* protocol.clientIds;
    for (const id of clients.keys()) if (!connected.has(id)) clients.delete(id);
    let windows = clients.get(clientId);
    if (!windows) clients.set(clientId, (windows = new Map()));
    let window = windows.get(requestId);
    if (!window) {
      window = { pending: 0 };
      windows.set(requestId, window);
    }
    return window;
  });
  const isFull = (window: Window) => window.pending >= MAX_PENDING_CHUNKS;

  return {
    ...protocol,
    run: (write) => {
      receive = write;
      return protocol.run((clientId, message) =>
        Effect.suspend(() => {
          if (message._tag === "Request" && COUNT_WINDOWED_STREAMS.has(message.tag)) {
            return openWindow(clientId, String(message.id)).pipe(
              Effect.andThen(write(clientId, message)),
            );
          }
          if (message._tag === "Interrupt") {
            clients.get(clientId)?.delete(String(message.requestId));
          } else if (message._tag === "Ack") {
            const window = windowFor(clientId, String(message.requestId));
            if (window) {
              const wasFull = isFull(window);
              window.pending = Math.max(0, window.pending - ackWindow);
              // The server already acked these chunks; only a window that reopens passes the Ack on.
              if (!wasFull || isFull(window)) return Effect.void;
            }
          }
          return write(clientId, message);
        }),
      );
    },
    send: (clientId, response, transferables) =>
      Effect.suspend(() => {
        const send = protocol.send(clientId, response, transferables);
        if (response._tag === "Exit") {
          clients.get(clientId)?.delete(String(response.requestId));
        } else if (response._tag === "Chunk") {
          const pushAndAck = (window: Window) => {
            window.pending += 1;
            if (isFull(window)) return send;
            return send.pipe(
              Effect.andThen(() =>
                receive(clientId, { _tag: "Ack", requestId: response.requestId }),
              ),
            );
          };
          const window = windowFor(clientId, String(response.requestId));
          if (window) return pushAndAck(window);
          // With batched Acks negotiated, window every stream so the client can batch uniformly.
          if (ackWindow > 1) {
            return openWindow(clientId, String(response.requestId)).pipe(
              Effect.flatMap(pushAndAck),
            );
          }
        }
        return send;
      }),
  };
}
