import * as Schema from "effect/Schema";

import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const STARTER_PROTOCOL_VERSION = 1;
/** The WebSocket upgrade query parameter that carries the client's protocol version. */
export const PROTOCOL_VERSION_QUERY_PARAM = "protocolVersion";

export const EnvironmentPlatform = Schema.Struct({
  os: Schema.Literals(["darwin", "linux", "windows", "unknown"]),
  arch: Schema.Literals(["arm64", "x64", "other"]),
});
export type EnvironmentPlatform = typeof EnvironmentPlatform.Type;

export const ExecutionEnvironmentDescriptor = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  platform: EnvironmentPlatform,
  serverVersion: TrimmedNonEmptyString,
  /** An integer, not a literal, so a client can name the mismatch instead of failing to decode. */
  protocolVersion: Schema.Int,
});
export type ExecutionEnvironmentDescriptor = typeof ExecutionEnvironmentDescriptor.Type;
