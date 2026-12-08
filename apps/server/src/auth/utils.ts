// @effect-diagnostics nodeBuiltinImport:off -- Effect's Digest is effectful; the cookie name stays a plain function.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";

import type { AuthClientMetadata, ClientDeviceType, ClientOs } from "@starter/contracts";
import { normalizeHostname } from "@starter/shared/hostClassification";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

const SESSION_COOKIE_NAME = "starter_session";

const shortHash = (value: string) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 12);

/**
 * Cookies span ports, so servers sharing a hostname need separate names. A remote-reachable
 * server keys its name to the environment so the cookie survives a port change.
 */
export function resolveSessionCookieName(input: {
  readonly mode: "web" | "desktop";
  readonly port: number;
  readonly host: string | undefined;
  readonly stateDir: string;
  readonly environmentId: string;
  readonly development: boolean;
}): string {
  if (input.mode === "desktop") return `${SESSION_COOKIE_NAME}_${input.port}`;
  if (!input.development && isRemoteReachableHost(input.host)) {
    return `${SESSION_COOKIE_NAME}_${shortHash(input.environmentId)}`;
  }
  return `${SESSION_COOKIE_NAME}_${input.port}_${shortHash(input.stateDir)}`;
}

/**
 * The loopback address a server given `host` listens on, or undefined when it may listen beyond
 * this machine. Unset means 127.0.0.1. Only a loopback literal or `localhost` counts: Node listens
 * on every interface for an empty host, and any other name resolves through DNS.
 */
export function loopbackBindAddress(host: string | undefined): string | undefined {
  if (host === undefined) return "127.0.0.1";
  const address = normalizeHostname(host);
  if (address === "localhost") return "127.0.0.1";
  return isLoopbackIpAddress(address) ? address : undefined;
}

export const isRemoteReachableHost = (host: string | undefined): boolean =>
  loopbackBindAddress(host) === undefined;

const isLoopbackIpAddress = (address: string): boolean =>
  (NodeNet.isIPv4(address) && address.startsWith("127.")) || address === "::1";

function nonEmpty(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeIpAddress(value: string | null | undefined): string | undefined {
  const normalized = nonEmpty(value);
  return normalized?.startsWith("::ffff:") ? normalized.slice("::ffff:".length) : normalized;
}

function inferDeviceType(userAgent: string | undefined): ClientDeviceType {
  if (!userAgent) return "unknown";
  const normalized = userAgent.toLowerCase();
  if (/ipad|tablet/.test(normalized)) return "tablet";
  if (/iphone|android.+mobile|mobile/.test(normalized)) return "phone";
  return "desktop";
}

function inferBrowser(userAgent: string | undefined): string | undefined {
  if (!userAgent) return undefined;
  const normalized = userAgent.toLowerCase();
  if (/edg(?:e|a|ios)?\//.test(normalized)) return "Edge";
  if (/opr\/|opios\//.test(normalized)) return "Opera";
  if (/firefox\/|fxios\//.test(normalized)) return "Firefox";
  if (/electron\//.test(normalized)) return "Electron";
  if (/chrome\/|crios\//.test(normalized)) return "Chrome";
  if (/safari\//.test(normalized)) return "Safari";
  return undefined;
}

function inferOs(userAgent: string | undefined): ClientOs | undefined {
  if (!userAgent) return undefined;
  const normalized = userAgent.toLowerCase();
  if (/iphone|ipad|ipod/.test(normalized)) return "iOS";
  if (/android/.test(normalized)) return "Android";
  if (/cros/.test(normalized)) return "ChromeOS";
  if (/mac os x|macintosh/.test(normalized)) return "macOS";
  if (/windows nt/.test(normalized)) return "Windows";
  if (/linux/.test(normalized)) return "Linux";
  return "other";
}

function remoteAddressOf(source: unknown): string | undefined {
  if (!source || typeof source !== "object") return undefined;
  const candidate = source as {
    readonly remoteAddress?: string | null;
    readonly socket?: { readonly remoteAddress?: string | null };
  };
  return normalizeIpAddress(candidate.socket?.remoteAddress ?? candidate.remoteAddress);
}

// A loopback peer is a local reverse proxy; trust only the entry it appended.
function resolveClientIpAddress(request: HttpServerRequest.HttpServerRequest): string | undefined {
  const peer = remoteAddressOf(request.source);
  if (!peer || !isLoopbackIpAddress(peer)) return peer;
  const forwarded = normalizeIpAddress(request.headers["x-forwarded-for"]?.split(",").at(-1));
  return forwarded && NodeNet.isIP(forwarded) !== 0 ? forwarded : peer;
}

export function deriveAuthClientMetadata(
  request: HttpServerRequest.HttpServerRequest,
  surface: AuthClientMetadata["surface"],
): AuthClientMetadata {
  const userAgent = nonEmpty(request.headers["user-agent"]);
  const ipAddress = resolveClientIpAddress(request);
  const os = inferOs(userAgent);
  const browser = inferBrowser(userAgent);
  return {
    deviceType: inferDeviceType(userAgent),
    ...(surface === undefined ? {} : { surface }),
    ...(ipAddress ? { ipAddress } : {}),
    ...(userAgent ? { userAgent } : {}),
    ...(os ? { os } : {}),
    ...(browser ? { browser } : {}),
  };
}
