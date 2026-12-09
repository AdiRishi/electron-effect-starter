import {
  EnvironmentAuthInvalidError,
  EnvironmentHttpApi,
  EnvironmentHttpBadRequestError,
  EnvironmentHttpNotFoundError,
  EnvironmentHttpUnauthorizedError,
  EnvironmentRequestInvalidError,
  EnvironmentScopeRequiredError,
} from "@starter/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as HttpClientError from "effect/http/HttpClientError";

const DeclaredEnvironmentHttpError = Schema.Union([
  EnvironmentAuthInvalidError,
  EnvironmentScopeRequiredError,
  EnvironmentRequestInvalidError,
  EnvironmentHttpBadRequestError,
  EnvironmentHttpUnauthorizedError,
  EnvironmentHttpNotFoundError,
]);
type DeclaredEnvironmentHttpError = typeof DeclaredEnvironmentHttpError.Type;
const isDeclaredEnvironmentHttpError = Schema.is(DeclaredEnvironmentHttpError);

class EnvironmentHttpFetchError extends Schema.TaggedError<
  EnvironmentHttpFetchError,
  { readonly brand: unique symbol }
>()("EnvironmentHttpFetchError", { requestUrl: Schema.String, cause: Schema.Defect() }) {
  override get message(): string {
    return `Could not reach ${this.requestUrl}.`;
  }
}

class EnvironmentHttpInvalidResponseError extends Schema.TaggedError<
  EnvironmentHttpInvalidResponseError,
  { readonly brand: unique symbol }
>()("EnvironmentHttpInvalidResponseError", { requestUrl: Schema.String, cause: Schema.Defect() }) {
  override get message(): string {
    return `${this.requestUrl} returned a response this client could not read.`;
  }
}

class EnvironmentHttpStatusError extends Schema.TaggedError<
  EnvironmentHttpStatusError,
  { readonly brand: unique symbol }
>()("EnvironmentHttpStatusError", { requestUrl: Schema.String, status: Schema.Number }) {
  override get message(): string {
    return `${this.requestUrl} returned status ${this.status}.`;
  }
}

class EnvironmentHttpTimeoutError extends Schema.TaggedError<
  EnvironmentHttpTimeoutError,
  { readonly brand: unique symbol }
>()("EnvironmentHttpTimeoutError", { requestUrl: Schema.String, timeoutMs: Schema.Number }) {
  override get message(): string {
    return `${this.requestUrl} did not answer within ${this.timeoutMs}ms.`;
  }
}

export type EnvironmentHttpRequestError =
  | DeclaredEnvironmentHttpError
  | EnvironmentHttpFetchError
  | EnvironmentHttpInvalidResponseError
  | EnvironmentHttpStatusError
  | EnvironmentHttpTimeoutError;

export const DEFAULT_ENVIRONMENT_HTTP_TIMEOUT_MS = 10_000;

const apiBaseUrl = (httpBaseUrl: string): string => {
  const url = new URL(httpBaseUrl);
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url.toString();
};

export const environmentEndpointUrl = (httpBaseUrl: string, pathname: string): string => {
  const url = new URL(apiBaseUrl(httpBaseUrl));
  url.pathname = pathname;
  return url.toString();
};

export const makeEnvironmentHttpClient = (httpBaseUrl: string) =>
  HttpApiClient.make(EnvironmentHttpApi, { baseUrl: apiBaseUrl(httpBaseUrl) });

export const bearerHeaders = (
  token: Redacted.Redacted<string> | null,
): { readonly authorization?: string } =>
  token === null ? {} : { authorization: `Bearer ${Redacted.value(token)}` };

/** Browser requests ride the session cookie; desktop sends a bearer token against wildcard CORS. */
export const authRequestInit = (token: Redacted.Redacted<string> | null): RequestInit => ({
  cache: "no-store",
  credentials: token === null ? "include" : "omit",
});

const toRequestError = (requestUrl: string, cause: unknown): EnvironmentHttpRequestError => {
  if (isDeclaredEnvironmentHttpError(cause)) return cause;
  if (Schema.isSchemaError(cause)) {
    return new EnvironmentHttpInvalidResponseError({ requestUrl, cause });
  }
  if (HttpClientError.isHttpClientError(cause) && cause.response !== undefined) {
    const status = cause.response.status;
    return status < 200 || status >= 300
      ? new EnvironmentHttpStatusError({ requestUrl, status })
      : new EnvironmentHttpInvalidResponseError({ requestUrl, cause });
  }
  return new EnvironmentHttpFetchError({ requestUrl, cause });
};

/** Bounds a typed client call and folds every failure into `EnvironmentHttpRequestError`. */
export const executeEnvironmentHttpRequest = <A, E, R>(
  requestUrl: string,
  timeoutMs: number,
  request: Effect.Effect<A, E, R>,
): Effect.Effect<A, EnvironmentHttpRequestError, R> =>
  request.pipe(
    Effect.mapError((cause) => toRequestError(requestUrl, cause)),
    Effect.timeoutOrElse({
      duration: Duration.millis(timeoutMs),
      orElse: () => Effect.fail(new EnvironmentHttpTimeoutError({ requestUrl, timeoutMs })),
    }),
  );
