import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Result from "effect/Result";

/** HMAC-SHA256 signatures over UTF-8 payloads, as unpadded base64url. */
export interface PayloadSigner {
  readonly sign: (payload: string) => Effect.Effect<string>;
  readonly verify: (payload: string, signature: string) => Effect.Effect<boolean>;
}

const utf8 = (value: string) => new TextEncoder().encode(value);

/** A signer for secret bytes the caller already holds. */
export const fromSecret = Effect.fn("PayloadSigner.fromSecret")(function* (secret: Uint8Array) {
  const mac = yield* Mac.Mac;
  const key = yield* Mac.key(Mac.hmacSha256, secret).pipe(Effect.orDie);
  return {
    sign: (payload) =>
      mac.sign(key, utf8(payload)).pipe(Effect.orDie, Effect.map(Base64Url.encode)),
    verify: (payload, signature) => {
      const tag = Base64Url.decode(signature);
      return Result.isFailure(tag)
        ? Effect.succeed(false)
        : mac.verify(key, tag.success, utf8(payload)).pipe(Effect.orDie);
    },
  } satisfies PayloadSigner;
});
