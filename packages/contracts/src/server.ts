import * as Schema from "effect/Schema";

import { ServerAuthDescriptor } from "./auth.ts";
import { IsoDateTime, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ExecutionEnvironmentDescriptor } from "./environment.ts";

export const DatabaseMigrationProgress = Schema.Struct({
  current: PositiveInt,
  total: PositiveInt,
});
export type DatabaseMigrationProgress = typeof DatabaseMigrationProgress.Type;

export const ServerConfig = Schema.Struct({
  environment: ExecutionEnvironmentDescriptor,
  auth: ServerAuthDescriptor,
  version: TrimmedNonEmptyString,
  startedAt: IsoDateTime,
});
export type ServerConfig = typeof ServerConfig.Type;

/** The configuration is fixed for the life of the server process, so the stream sends one snapshot. */
export const ServerConfigStreamEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("snapshot"),
  config: ServerConfig,
});
export type ServerConfigStreamEvent = typeof ServerConfigStreamEvent.Type;
