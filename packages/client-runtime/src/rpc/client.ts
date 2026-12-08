import { WS_METHODS, type WsRpcGroup } from "@starter/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as Rpc from "effect/rpc/Rpc";
import * as RpcClientError from "effect/rpc/RpcClientError";
import type * as RpcGroup from "effect/rpc/RpcGroup";

import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "./protocol.ts";
import type { RpcSession } from "./session.ts";

export class EnvironmentRpcUnavailableError extends Schema.TaggedError<EnvironmentRpcUnavailableError>()(
  "EnvironmentRpcUnavailableError",
  { environmentId: Schema.String, message: Schema.String },
) {}

type WsRpcs = RpcGroup.Rpcs<typeof WsRpcGroup>;
type StreamRpc<R> = R extends Rpc.Any
  ? Rpc.Success<R> extends Stream.Stream<infer _A, infer _E, infer _R>
    ? R
    : never
  : never;
type RpcMethod<Tag extends EnvironmentRpcTag> = WsRpcProtocolClient[Tag];
type ReturnOf<Tag extends EnvironmentRpcTag> = ReturnType<RpcMethod<Tag>>;
// The client returns a queue instead when called with `asQueue`.
type StreamOf<Tag extends EnvironmentStreamRpcTag> = Extract<
  ReturnOf<Tag>,
  Stream.Stream<unknown, unknown, unknown>
>;

export type EnvironmentRpcTag = Rpc.Tag<WsRpcs>;
export type EnvironmentStreamRpcTag = Rpc.Tag<StreamRpc<WsRpcs>>;
export type EnvironmentUnaryRpcTag = Exclude<EnvironmentRpcTag, EnvironmentStreamRpcTag>;
export type EnvironmentRpcInput<Tag extends EnvironmentRpcTag> = Parameters<RpcMethod<Tag>>[0];
export type EnvironmentRpcSuccess<Tag extends EnvironmentUnaryRpcTag> = Effect.Success<
  ReturnOf<Tag>
>;
export type EnvironmentRpcFailure<Tag extends EnvironmentUnaryRpcTag> = Effect.Error<ReturnOf<Tag>>;
export type EnvironmentRpcStreamValue<Tag extends EnvironmentStreamRpcTag> = Stream.Success<
  StreamOf<Tag>
>;
export type EnvironmentRpcStreamFailure<Tag extends EnvironmentStreamRpcTag> = Stream.Error<
  StreamOf<Tag>
>;

export const isRpcClientError = Schema.is(RpcClientError.RpcClientError);

/** The socket dropped before the reply arrived, so the server may or may not have applied it. */
export const isLostTransportCause = (cause: Cause.Cause<unknown>) =>
  // Closing the session interrupts the request, which can beat the protocol error.
  Cause.hasInterruptsOnly(cause) ||
  cause.reasons.some((reason) => reason._tag === "Fail" && isRpcClientError(reason.error));

const MAX_STREAM_RETRY_DELAY_MS = 30_000;
const STREAM_FAILURE_RETRY_DELAY = Duration.seconds(1);

export const subscriptionRetryDelay = (base: Duration.Input, retries: number) =>
  Duration.millis(
    Math.min(
      Duration.toMillis(Duration.fromInputUnsafe(base)) * 2 ** retries,
      MAX_STREAM_RETRY_DELAY_MS,
    ),
  );

export class EnvironmentRpcClient extends Context.Service<
  EnvironmentRpcClient,
  {
    /**
     * Sends one request on the live session. It fails at once while no session
     * is live and is never replayed on the next one, so a mutation runs at most once.
     */
    readonly request: <Tag extends EnvironmentUnaryRpcTag>(
      tag: Tag,
      input: EnvironmentRpcInput<Tag>,
    ) => Effect.Effect<
      EnvironmentRpcSuccess<Tag>,
      EnvironmentRpcFailure<Tag> | EnvironmentRpcUnavailableError
    >;
    /** Like `request`, on a session the caller already holds. */
    readonly requestInSession: <Tag extends EnvironmentUnaryRpcTag>(
      session: RpcSession,
      tag: Tag,
      input: EnvironmentRpcInput<Tag>,
    ) => Effect.Effect<EnvironmentRpcSuccess<Tag>, EnvironmentRpcFailure<Tag>>;
    /**
     * Follows every session the supervisor publishes. A transport failure or
     * an unreadable chunk on a live session resubscribes after an exponential
     * delay; a replaced session resubscribes at once.
     */
    readonly subscribe: <Tag extends EnvironmentStreamRpcTag>(
      tag: Tag,
      input: EnvironmentRpcInput<Tag>,
    ) => Stream.Stream<EnvironmentRpcStreamValue<Tag>, EnvironmentRpcStreamFailure<Tag>>;
  }
>()("@starter/client-runtime/rpc/client/EnvironmentRpcClient") {}

const make = Effect.gen(function* () {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const environmentId = supervisor.target.environmentId;

  const currentSession = SubscriptionRef.get(supervisor.session).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () =>
          Effect.fail(
            new EnvironmentRpcUnavailableError({
              environmentId,
              message: `${supervisor.target.label} is not connected.`,
            }),
          ),
        onSome: Effect.succeed,
      }),
    ),
  );

  const requestInSession = <Tag extends EnvironmentUnaryRpcTag>(
    session: RpcSession,
    tag: Tag,
    input: EnvironmentRpcInput<Tag>,
  ) => {
    const method = session.client[tag] as (
      input: EnvironmentRpcInput<Tag>,
    ) => Effect.Effect<EnvironmentRpcSuccess<Tag>, EnvironmentRpcFailure<Tag>>;
    return method(input).pipe(
      Effect.withSpan("EnvironmentRpc.request", {
        attributes: { "environment.id": environmentId, "rpc.method": tag },
      }),
    );
  };

  const request = <Tag extends EnvironmentUnaryRpcTag>(tag: Tag, input: EnvironmentRpcInput<Tag>) =>
    currentSession.pipe(Effect.flatMap((session) => requestInSession(session, tag, input)));

  const subscribe = <Tag extends EnvironmentStreamRpcTag>(
    tag: Tag,
    input: EnvironmentRpcInput<Tag>,
  ): Stream.Stream<EnvironmentRpcStreamValue<Tag>, EnvironmentRpcStreamFailure<Tag>> =>
    SubscriptionRef.changes(supervisor.session).pipe(
      Stream.switchMap(
        Option.match({
          onNone: () => Stream.empty,
          onSome: (session) => {
            // The server config stream replays the session's own snapshot
            // instead of opening a second subscription.
            const method: unknown =
              tag === WS_METHODS.subscribeServerConfig
                ? session.subscribeServerConfig
                : session.client[tag];
            const open = method as (
              input: EnvironmentRpcInput<Tag>,
            ) => Stream.Stream<EnvironmentRpcStreamValue<Tag>, EnvironmentRpcStreamFailure<Tag>>;
            // Not reset by a first value: a stream can emit before every chunk failure.
            let retries = 0;
            const subscribeToSession = (): Stream.Stream<
              EnvironmentRpcStreamValue<Tag>,
              EnvironmentRpcStreamFailure<Tag>
            > =>
              Stream.suspend(() => open(input)).pipe(
                Stream.catchCause((cause) => {
                  const isTransportFailure =
                    cause.reasons.length > 0 &&
                    cause.reasons.every(
                      (reason) => reason._tag === "Fail" && isRpcClientError(reason.error),
                    );
                  // The RPC client dies with a SchemaError when one chunk fails to
                  // decode, ending only that request while the socket stays open.
                  const isChunkDecodeDefect =
                    cause.reasons.length > 0 &&
                    cause.reasons.every(
                      (reason) => reason._tag === "Die" && Schema.isSchemaError(reason.defect),
                    );
                  // Both end one stream while the session can stay healthy, so
                  // nothing else would replace it. A dead session is replaced by
                  // the supervisor, which interrupts this retry through switchMap.
                  if (isTransportFailure || isChunkDecodeDefect) {
                    return Stream.fromEffect(
                      Effect.logWarning("Durable RPC subscription ended; resubscribing.", {
                        method: tag,
                        environmentId,
                        cause: Cause.pretty(cause),
                      }).pipe(
                        Effect.andThen(
                          Effect.sleep(
                            subscriptionRetryDelay(STREAM_FAILURE_RETRY_DELAY, retries++),
                          ),
                        ),
                      ),
                    ).pipe(Stream.drain, Stream.concat(subscribeToSession()));
                  }
                  // Closing a session fails its open streams with an interrupt.
                  // Wait for the next session rather than end for good.
                  if (Cause.hasInterruptsOnly(cause)) return Stream.empty;
                  return Stream.failCause(cause);
                }),
              );
            return subscribeToSession();
          },
        }),
      ),
      Stream.withSpan("EnvironmentRpc.subscribe", { attributes: { "rpc.method": tag } }),
    );

  return EnvironmentRpcClient.of({ request, requestInSession, subscribe });
});

export const layer = Layer.effect(EnvironmentRpcClient, make);
