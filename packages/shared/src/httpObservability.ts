import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as UrlParams from "effect/http/UrlParams";

// Socket tickets, pairing tokens, and OAuth codes travel in query strings, as do API keys.
export const layer = Layer.effect(
  UrlParams.CurrentRedactedNames,
  Effect.map(UrlParams.CurrentRedactedNames, (names) => [
    ...names,
    "wsTicket",
    "token",
    "pairingUrl",
    "code",
    "state",
    "challenge",
    "access_token",
    "api_key",
    "apikey",
    "key",
  ]),
);
