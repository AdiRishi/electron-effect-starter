import { ENVIRONMENT_DESCRIPTOR_PATH, WS_PATH } from "@starter/contracts";
import { deriveWsBaseUrl } from "@starter/shared/advertisedEndpoint";
import * as Effect from "effect/Effect";

import {
  DEFAULT_ENVIRONMENT_HTTP_TIMEOUT_MS,
  environmentEndpointUrl,
  executeEnvironmentHttpRequest,
  makeEnvironmentHttpClient,
} from "../rpc/http.ts";

export const fetchEnvironmentDescriptor = Effect.fn("EnvironmentDescriptor.fetch")(
  function* (input: { readonly httpBaseUrl: string; readonly timeoutMs?: number }) {
    const client = yield* makeEnvironmentHttpClient(input.httpBaseUrl);
    return yield* executeEnvironmentHttpRequest(
      environmentEndpointUrl(input.httpBaseUrl, ENVIRONMENT_DESCRIPTOR_PATH),
      input.timeoutMs ?? DEFAULT_ENVIRONMENT_HTTP_TIMEOUT_MS,
      client.metadata.descriptor(),
    );
  },
);

/** The RPC socket URL for an HTTP origin, such as `wss://host/ws` for `https://host/app`. */
export function deriveWsUrl(httpBaseUrl: string): string {
  const url = new URL(deriveWsBaseUrl(httpBaseUrl));
  url.pathname = WS_PATH;
  return url.toString();
}
