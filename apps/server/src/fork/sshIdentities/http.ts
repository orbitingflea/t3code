import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type {
  EnvironmentAuthInvalidError,
  EnvironmentInternalError,
} from "@t3tools/contracts/environmentHttp";
import type { EnvironmentScopeRequiredError } from "@t3tools/contracts/environmentConnectHttp";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../../auth/http.ts";
import { API_MAX_BODY_BYTES } from "../../http.ts";
import { readSshIdentitiesConfig, resolveOwnerFromRequest } from "./config.ts";
import {
  isSshIdentityError,
  NO_STORE_HEADERS,
  SshIdentityError,
  sshIdentityError,
} from "./schema.ts";
import { makeSshIdentitiesService, type SshIdentitiesServiceOptions } from "./service.ts";

const SSH_IDENTITIES_PATH = "/api/ssh-identities" as const;
const SSH_IDENTITIES_GITHUB_PATH = "/api/ssh-identities/github" as const;
const SSH_IDENTITIES_PUBLIC_KEY_PATH = "/api/ssh-identities/public-key" as const;
const SSH_IDENTITY_BY_ID_PATH = "/api/ssh-identities/:id" as const;
const SSH_IDENTITY_REFRESH_PATH = "/api/ssh-identities/:id/refresh" as const;

const AddGitHubBody = Schema.Struct({
  username: Schema.String,
});

const AddPublicKeyBody = Schema.Struct({
  publicKey: Schema.String,
  label: Schema.optional(Schema.NullOr(Schema.String)),
});

const decodeAddGitHubBody = Schema.decodeUnknownEffect(AddGitHubBody);
const decodeAddPublicKeyBody = Schema.decodeUnknownEffect(AddPublicKeyBody);

const authenticateOperateRequest = Effect.fnUntraced(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* serverAuth.authenticateHttpRequest(request).pipe(
    Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
      failEnvironmentAuthInvalid(
        EnvironmentAuth.serverAuthCredentialReason(error),
        EnvironmentAuth.serverAuthDpopFailureReason(error),
      ),
    ),
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
      failEnvironmentInternal("internal_error", error),
    ),
  );
  if (!session.scopes.includes(AuthOrchestrationOperateScope)) {
    return yield* failEnvironmentScopeRequired(AuthOrchestrationOperateScope);
  }
  return request;
});

const readJsonBody = Effect.fn("ForkSshIdentitiesHttp.readJsonBody")(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  const contentLength = request.headers["content-length"];
  if (contentLength !== undefined && Number(contentLength) > API_MAX_BODY_BYTES) {
    return yield* sshIdentityError(
      "invalid_request",
      "Request body exceeds the maximum allowed size.",
    );
  }
  return yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(API_MAX_BODY_BYTES)),
    Effect.tapError((cause) =>
      Effect.logDebug("Rejected invalid SSH identities JSON body", { cause }),
    ),
    Effect.mapError(
      () =>
        new SshIdentityError({
          code: "invalid_request",
          message: "Request body must be valid JSON.",
        }),
    ),
  );
});

const mapUnexpectedFailure = <A, E, R>(effect: Effect.Effect<A, E | SshIdentityError, R>) =>
  effect.pipe(
    Effect.catchIf(
      (error): error is Exclude<E, SshIdentityError> => !isSshIdentityError(error),
      (error) => failEnvironmentInternal("internal_error", error),
    ),
  );

const catchSshIdentityHttpErrors = <R>(
  effect: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    | SshIdentityError
    | EnvironmentAuthInvalidError
    | EnvironmentScopeRequiredError
    | EnvironmentInternalError,
    R
  >,
) =>
  effect.pipe(
    Effect.catchTags({
      SshIdentityError: HttpServerRespondable.toResponse,
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
    }),
    Effect.map((response) => HttpServerResponse.setHeaders(response, NO_STORE_HEADERS)),
  );

export const layerWithOptions = (options?: SshIdentitiesServiceOptions) =>
  Layer.unwrap(
    Effect.map(makeSshIdentitiesService(options), (service) =>
      Layer.mergeAll(
        HttpRouter.add(
          "GET",
          SSH_IDENTITIES_PATH,
          catchSshIdentityHttpErrors(
            Effect.gen(function* () {
              const request = yield* authenticateOperateRequest();
              const config = yield* readSshIdentitiesConfig();
              const owner = resolveOwnerFromRequest(request, config.authEmailHeader);
              const entries = yield* mapUnexpectedFailure(service.list(owner.ownerKey));
              return HttpServerResponse.jsonUnsafe(
                {
                  ownerEmail: owner.ownerEmail,
                  webEditorUrl: config.webEditorUrl,
                  entries,
                },
                { status: 200, headers: NO_STORE_HEADERS },
              );
            }),
          ),
        ),
        HttpRouter.add(
          "POST",
          SSH_IDENTITIES_GITHUB_PATH,
          catchSshIdentityHttpErrors(
            Effect.gen(function* () {
              const request = yield* authenticateOperateRequest();
              const config = yield* readSshIdentitiesConfig();
              const owner = resolveOwnerFromRequest(request, config.authEmailHeader);
              const rawBody = yield* readJsonBody(request);
              const body = yield* decodeAddGitHubBody(rawBody).pipe(
                Effect.tapError((cause) =>
                  Effect.logDebug("Rejected invalid add-GitHub SSH identity payload", { cause }),
                ),
                Effect.mapError(
                  () =>
                    new SshIdentityError({
                      code: "invalid_request",
                      message: "Request body must include a username string.",
                    }),
                ),
              );
              const entry = yield* mapUnexpectedFailure(
                service.addGitHub(owner.ownerKey, body.username),
              );
              return HttpServerResponse.jsonUnsafe(
                { entry },
                { status: 201, headers: NO_STORE_HEADERS },
              );
            }),
          ),
        ),
        HttpRouter.add(
          "POST",
          SSH_IDENTITIES_PUBLIC_KEY_PATH,
          catchSshIdentityHttpErrors(
            Effect.gen(function* () {
              const request = yield* authenticateOperateRequest();
              const config = yield* readSshIdentitiesConfig();
              const owner = resolveOwnerFromRequest(request, config.authEmailHeader);
              const rawBody = yield* readJsonBody(request);
              const body = yield* decodeAddPublicKeyBody(rawBody).pipe(
                Effect.tapError((cause) =>
                  Effect.logDebug("Rejected invalid add-public-key SSH identity payload", {
                    cause,
                  }),
                ),
                Effect.mapError(
                  () =>
                    new SshIdentityError({
                      code: "invalid_request",
                      message: "Request body must include a publicKey string.",
                    }),
                ),
              );
              const entry = yield* mapUnexpectedFailure(
                service.addPublicKey(owner.ownerKey, body.publicKey, body.label),
              );
              return HttpServerResponse.jsonUnsafe(
                { entry },
                { status: 201, headers: NO_STORE_HEADERS },
              );
            }),
          ),
        ),
        HttpRouter.add(
          "DELETE",
          SSH_IDENTITY_BY_ID_PATH,
          catchSshIdentityHttpErrors(
            Effect.gen(function* () {
              const request = yield* authenticateOperateRequest();
              const config = yield* readSshIdentitiesConfig();
              const owner = resolveOwnerFromRequest(request, config.authEmailHeader);
              const params = yield* HttpRouter.params;
              const id = params.id?.trim() ?? "";
              if (id.length === 0) {
                return yield* sshIdentityError("not_found", "SSH identity was not found.");
              }
              const result = yield* mapUnexpectedFailure(service.deleteEntry(owner.ownerKey, id));
              return HttpServerResponse.jsonUnsafe(result, {
                status: 200,
                headers: NO_STORE_HEADERS,
              });
            }),
          ),
        ),
        HttpRouter.add(
          "POST",
          SSH_IDENTITY_REFRESH_PATH,
          catchSshIdentityHttpErrors(
            Effect.gen(function* () {
              const request = yield* authenticateOperateRequest();
              const config = yield* readSshIdentitiesConfig();
              const owner = resolveOwnerFromRequest(request, config.authEmailHeader);
              const params = yield* HttpRouter.params;
              const id = params.id?.trim() ?? "";
              if (id.length === 0) {
                return yield* sshIdentityError("not_found", "SSH identity was not found.");
              }
              const entry = yield* mapUnexpectedFailure(service.refreshGitHub(owner.ownerKey, id));
              return HttpServerResponse.jsonUnsafe(
                { entry },
                { status: 200, headers: NO_STORE_HEADERS },
              );
            }),
          ),
        ),
      ),
    ),
  );

export const layer = layerWithOptions();
