import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";

import {
  AuthAccessStreamError,
  AuthAccessStreamEvent,
  EnvironmentAuthorizationError,
} from "./auth.ts";
import { IsoDateTime } from "./baseSchemas.ts";
import {
  CreateNoteInput,
  DeleteNoteInput,
  Note,
  NoteNotFoundError,
  NotesStreamEvent,
  UpdateNoteInput,
} from "./notes.ts";
import { ServerConfig, ServerConfigStreamEvent, ServerLifecycleStreamEvent } from "./server.ts";

export const WS_PATH = "/ws";

export const WS_METHODS = {
  serverProbe: "server.probe",
  serverGetConfig: "server.getConfig",
  subscribeServerConfig: "subscribeServerConfig",
  subscribeServerLifecycle: "subscribeServerLifecycle",
  subscribeAuthAccess: "subscribeAuthAccess",
  notesList: "notes.list",
  notesCreate: "notes.create",
  notesUpdate: "notes.update",
  notesDelete: "notes.delete",
  notesSubscribe: "notes.subscribe",
} as const;

const WsServerProbeRpc = Rpc.make(WS_METHODS.serverProbe, {
  payload: Schema.Struct({}),
  success: Schema.Struct({
    serverTime: Schema.optionalKey(IsoDateTime),
  }),
  error: EnvironmentAuthorizationError,
});

const WsServerGetConfigRpc = Rpc.make(WS_METHODS.serverGetConfig, {
  payload: Schema.Struct({}),
  success: ServerConfig,
  error: EnvironmentAuthorizationError,
});

const WsSubscribeServerConfigRpc = Rpc.make(WS_METHODS.subscribeServerConfig, {
  payload: Schema.Struct({}),
  success: ServerConfigStreamEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsSubscribeServerLifecycleRpc = Rpc.make(WS_METHODS.subscribeServerLifecycle, {
  payload: Schema.Struct({}),
  success: ServerLifecycleStreamEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsSubscribeAuthAccessRpc = Rpc.make(WS_METHODS.subscribeAuthAccess, {
  payload: Schema.Struct({}),
  success: AuthAccessStreamEvent,
  error: Schema.Union([AuthAccessStreamError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsNotesListRpc = Rpc.make(WS_METHODS.notesList, {
  payload: Schema.Struct({}),
  success: Schema.Array(Note),
  error: EnvironmentAuthorizationError,
});

const WsNotesCreateRpc = Rpc.make(WS_METHODS.notesCreate, {
  payload: CreateNoteInput,
  success: Note,
  error: EnvironmentAuthorizationError,
});

const WsNotesUpdateRpc = Rpc.make(WS_METHODS.notesUpdate, {
  payload: UpdateNoteInput,
  success: Note,
  error: Schema.Union([NoteNotFoundError, EnvironmentAuthorizationError]),
});

const WsNotesDeleteRpc = Rpc.make(WS_METHODS.notesDelete, {
  payload: DeleteNoteInput,
  error: Schema.Union([NoteNotFoundError, EnvironmentAuthorizationError]),
});

const WsNotesSubscribeRpc = Rpc.make(WS_METHODS.notesSubscribe, {
  payload: Schema.Struct({}),
  success: NotesStreamEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});

export class RpcScopeAuthorization extends RpcMiddleware.Service<RpcScopeAuthorization>()(
  "starter/contracts/RpcScopeAuthorization",
  { error: EnvironmentAuthorizationError },
) {}

export const WsRpcGroup = RpcGroup.make(
  WsServerProbeRpc,
  WsServerGetConfigRpc,
  WsSubscribeServerConfigRpc,
  WsSubscribeServerLifecycleRpc,
  WsSubscribeAuthAccessRpc,
  WsNotesListRpc,
  WsNotesCreateRpc,
  WsNotesUpdateRpc,
  WsNotesDeleteRpc,
  WsNotesSubscribeRpc,
).middleware(RpcScopeAuthorization);

export type WsRpcMethod = Rpc.Tag<RpcGroup.Rpcs<typeof WsRpcGroup>>;
