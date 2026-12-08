import {
  Connection,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
} from "@starter/client-runtime/connection";
import { deriveWsUrl, fetchEnvironmentDescriptor } from "@starter/client-runtime/environment";
import { PrimaryEnvironmentAuth } from "@starter/client-runtime/platform";
import { createAuthAccessAtom } from "@starter/client-runtime/state/auth";
import { createNotesAtoms } from "@starter/client-runtime/state/notes";
import { makeClientRuntimeContext } from "@starter/client-runtime/state/runtime";
import type { ExecutionEnvironmentDescriptor } from "@starter/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Socket from "effect/socket/Socket";

import { type Backend, runBackend } from "./backend.ts";
import { browserPlatformLayer } from "./platform.ts";

function createClientEnvironment(backend: Backend, descriptor: ExecutionEnvironmentDescriptor) {
  const target = new PrimaryConnectionTarget({
    environmentId: descriptor.environmentId,
    label: descriptor.label,
    httpBaseUrl: backend.httpBaseUrl,
    wsBaseUrl: deriveWsUrl(backend.httpBaseUrl),
  });
  const layer = Connection.layer(target, { initiallyDesired: true }).pipe(
    Layer.provide(
      Layer.mergeAll(
        browserPlatformLayer,
        FetchHttpClient.layer,
        Socket.layerWebSocketConstructorGlobal,
        Layer.succeed(PrimaryEnvironmentAuth, backend.auth),
      ),
    ),
  );
  const context = makeClientRuntimeContext(layer);
  return {
    backend,
    descriptor,
    context,
    notes: createNotesAtoms(context),
    authAccessAtom: createAuthAccessAtom(context),
    retryConnectionAtom: context.runtime.fn(() =>
      EnvironmentSupervisor.EnvironmentSupervisor.pipe(
        Effect.flatMap((supervisor) => supervisor.retryNow),
      ),
    ),
  };
}

export type ClientEnvironment = ReturnType<typeof createClientEnvironment>;

/** The target needs the server's environment id, so the descriptor is read before the first connection. */
export async function connectClient(backend: Backend): Promise<ClientEnvironment> {
  const descriptor = await runBackend(
    backend,
    fetchEnvironmentDescriptor({ httpBaseUrl: backend.httpBaseUrl }),
  );
  return createClientEnvironment(backend, descriptor);
}
