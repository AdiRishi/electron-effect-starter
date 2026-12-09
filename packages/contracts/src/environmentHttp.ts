import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import {
  AuthBootstrapInput,
  AuthBootstrapResult,
  AuthCreatePairingLinkInput,
  AuthPairingLinkResult,
  AuthPairingLinkRevokeResult,
  AuthRevokePairingLinkInput,
  AuthScope,
  AuthSessionMethod,
  AuthSessionRole,
  AuthSessionStatus,
  AuthWsTicketResult,
  RevokeSessionInput,
} from "./auth.ts";
import { AuthSessionId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ExecutionEnvironmentDescriptor } from "./environment.ts";

export const ENVIRONMENT_DESCRIPTOR_PATH = "/.well-known/starter/environment";

export const AUTH_HTTP_PATHS = {
  bootstrap: "/api/auth/bootstrap",
  session: "/api/auth/session",
  wsTicket: "/api/auth/ws-ticket",
  logout: "/api/auth/logout",
  revokeSession: "/api/auth/sessions/revoke",
  pairingLinks: "/api/auth/pairing-links",
  revokePairingLink: "/api/auth/pairing-links/revoke",
} as const;

const OptionalBearerHeaders = Schema.Struct({
  authorization: Schema.optionalKey(Schema.String),
});

export const EnvironmentRequestInvalidReason = Schema.Literals(["invalid_scope"]);
export type EnvironmentRequestInvalidReason = typeof EnvironmentRequestInvalidReason.Type;

export const EnvironmentAuthInvalidReason = Schema.Literals([
  "missing_credential",
  "invalid_credential",
]);
export type EnvironmentAuthInvalidReason = typeof EnvironmentAuthInvalidReason.Type;

export class EnvironmentRequestInvalidError extends Schema.TaggedError<
  EnvironmentRequestInvalidError,
  { readonly brand: unique symbol }
>()(
  "EnvironmentRequestInvalidError",
  {
    code: Schema.Literal("invalid_request"),
    reason: EnvironmentRequestInvalidReason,
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 400 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(EnvironmentRequestInvalidError)(this, { status: 400 });
  }

  override get message(): string {
    return `The environment rejected the request (${this.reason}).`;
  }
}

export class EnvironmentAuthInvalidError extends Schema.TaggedError<
  EnvironmentAuthInvalidError,
  { readonly brand: unique symbol }
>()(
  "EnvironmentAuthInvalidError",
  {
    code: Schema.Literal("auth_invalid"),
    reason: EnvironmentAuthInvalidReason,
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 401 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(EnvironmentAuthInvalidError)(this, { status: 401 });
  }

  override get message(): string {
    return `The environment rejected this client's credentials (${this.reason}).`;
  }
}

export class EnvironmentScopeRequiredError extends Schema.TaggedError<
  EnvironmentScopeRequiredError,
  { readonly brand: unique symbol }
>()(
  "EnvironmentScopeRequiredError",
  {
    code: Schema.Literal("insufficient_scope"),
    requiredScope: AuthScope,
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 403 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(EnvironmentScopeRequiredError)(this, { status: 403 });
  }

  override get message(): string {
    return `This request needs the ${this.requiredScope} scope, which this client does not have.`;
  }
}

export class EnvironmentHttpBadRequestError extends Schema.TaggedError<
  EnvironmentHttpBadRequestError,
  { readonly brand: unique symbol }
>()("EnvironmentHttpBadRequestError", { message: Schema.String }, { httpApiStatus: 400 }) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(EnvironmentHttpBadRequestError)(this, { status: 400 });
  }
}

export class EnvironmentHttpUnauthorizedError extends Schema.TaggedError<
  EnvironmentHttpUnauthorizedError,
  { readonly brand: unique symbol }
>()("EnvironmentHttpUnauthorizedError", { message: Schema.String }, { httpApiStatus: 401 }) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(EnvironmentHttpUnauthorizedError)(this, { status: 401 });
  }
}

export class EnvironmentHttpNotFoundError extends Schema.TaggedError<
  EnvironmentHttpNotFoundError,
  { readonly brand: unique symbol }
>()("EnvironmentHttpNotFoundError", { message: Schema.String }, { httpApiStatus: 404 }) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(EnvironmentHttpNotFoundError)(this, { status: 404 });
  }
}

export interface EnvironmentSessionPrincipalShape {
  readonly sessionId: AuthSessionId;
  readonly subject: string;
  readonly role: AuthSessionRole;
  readonly method: AuthSessionMethod;
  readonly scopes: ReadonlySet<AuthScope>;
  readonly expiresAt: DateTime.Utc;
}

export class EnvironmentAuthenticatedPrincipal extends Context.Service<
  EnvironmentAuthenticatedPrincipal,
  EnvironmentSessionPrincipalShape
>()("@starter/contracts/environmentHttp/EnvironmentAuthenticatedPrincipal") {}

export class EnvironmentAuthenticatedAuth extends HttpApiMiddleware.Service<
  EnvironmentAuthenticatedAuth,
  { provides: EnvironmentAuthenticatedPrincipal }
>()("@starter/contracts/environmentHttp/EnvironmentAuthenticatedAuth", {
  error: [EnvironmentAuthInvalidError],
}) {}

class EnvironmentMetadataHttpApi extends HttpApiGroup.make("metadata").add(
  HttpApiEndpoint.get("descriptor", ENVIRONMENT_DESCRIPTOR_PATH, {
    success: ExecutionEnvironmentDescriptor,
  }),
) {}

class EnvironmentAuthHttpApi extends HttpApiGroup.make("auth")
  .add(
    HttpApiEndpoint.post("bootstrap", AUTH_HTTP_PATHS.bootstrap, {
      payload: AuthBootstrapInput,
      success: AuthBootstrapResult,
      error: [EnvironmentAuthInvalidError, EnvironmentHttpBadRequestError],
    }),
  )
  .add(
    HttpApiEndpoint.get("session", AUTH_HTTP_PATHS.session, {
      headers: OptionalBearerHeaders,
      success: AuthSessionStatus,
    }),
  )
  .add(
    HttpApiEndpoint.post("wsTicket", AUTH_HTTP_PATHS.wsTicket, {
      headers: OptionalBearerHeaders,
      success: AuthWsTicketResult,
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("logout", AUTH_HTTP_PATHS.logout, {
      headers: OptionalBearerHeaders,
      success: HttpApiSchema.NoContent,
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("revokeSession", AUTH_HTTP_PATHS.revokeSession, {
      headers: OptionalBearerHeaders,
      payload: RevokeSessionInput,
      success: HttpApiSchema.NoContent,
      error: [
        EnvironmentScopeRequiredError,
        EnvironmentHttpBadRequestError,
        EnvironmentHttpNotFoundError,
      ],
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("createPairingLink", AUTH_HTTP_PATHS.pairingLinks, {
      headers: OptionalBearerHeaders,
      payload: AuthCreatePairingLinkInput,
      success: AuthPairingLinkResult,
      error: [EnvironmentScopeRequiredError, EnvironmentRequestInvalidError],
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("revokePairingLink", AUTH_HTTP_PATHS.revokePairingLink, {
      headers: OptionalBearerHeaders,
      payload: AuthRevokePairingLinkInput,
      success: AuthPairingLinkRevokeResult,
      error: [EnvironmentScopeRequiredError],
    }).middleware(EnvironmentAuthenticatedAuth),
  ) {}

export class EnvironmentHttpApi extends HttpApi.make("environment")
  .add(EnvironmentMetadataHttpApi)
  .add(EnvironmentAuthHttpApi) {}
