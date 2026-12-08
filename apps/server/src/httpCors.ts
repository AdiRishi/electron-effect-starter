import {
  DESKTOP_APP_HOST,
  DESKTOP_DEV_SCHEME,
  DESKTOP_PROD_SCHEME,
} from "@starter/shared/devProxy";

export const browserApiCorsAllowedMethods = ["GET", "POST", "OPTIONS"] as const;
export const browserApiCorsAllowedHeaders = [
  "authorization",
  "b3",
  "traceparent",
  "content-type",
  "if-none-match",
  "if-modified-since",
] as const;
export const browserApiCorsExposedHeaders = ["etag"] as const;

/** Origins of the packaged and development desktop renderers, which call the server cross-origin. */
export const DESKTOP_RENDERER_ORIGINS: ReadonlyArray<string> = [
  `${DESKTOP_PROD_SCHEME}://${DESKTOP_APP_HOST}`,
  `${DESKTOP_DEV_SCHEME}://${DESKTOP_APP_HOST}`,
];
