import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { failEnvironmentInternal } from "../../auth/http.ts";
import { API_MAX_BODY_BYTES } from "../../http.ts";
import { withAuthenticatedRawRoute } from "../authenticatedRoute.ts";
import {
  readSshIdentitiesConfig,
  resolveOwnerFromRequest,
  type ResolvedSshOwner,
  type SshIdentitiesConfig,
} from "./config.ts";
import { isSshIdentityError, SshIdentityError } from "./schema.ts";
import { makeSshIdentitiesService, type SshIdentitiesServiceOptions } from "./service.ts";

const AddGitHubBody = Schema.Struct({ username: Schema.String });
const AddPublicKeyBody = Schema.Struct({
  publicKey: Schema.String,
  label: Schema.optional(Schema.NullOr(Schema.String)),
});

const readBody = <A>(schema: Schema.ConstraintDecoder<A, never>, message: string) =>
  HttpServerRequest.schemaBodyJson(schema).pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(API_MAX_BODY_BYTES)),
    Effect.tapError((cause) => Effect.logDebug("Rejected SSH identities request body", { cause })),
    Effect.mapError(() => new SshIdentityError({ code: "invalid_request", message })),
  );

const entryId = Effect.map(HttpRouter.params, ({ id = "" }) => id);

const route = <E, R>(
  method: "GET" | "POST" | "DELETE",
  path: HttpRouter.PathInput,
  status: number,
  handler: (owner: ResolvedSshOwner, config: SshIdentitiesConfig) => Effect.Effect<unknown, E, R>,
) =>
  HttpRouter.add(
    method,
    path,
    withAuthenticatedRawRoute(AuthOrchestrationOperateScope, () =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const config = yield* readSshIdentitiesConfig();
        const owner = resolveOwnerFromRequest(request, config.authEmailHeader);
        return HttpServerResponse.jsonUnsafe(yield* handler(owner, config), { status });
      }).pipe(
        Effect.catch((error) =>
          isSshIdentityError(error)
            ? HttpServerRespondable.toResponse(error)
            : failEnvironmentInternal("internal_error", error).pipe(
                Effect.catch(HttpServerRespondable.toResponse),
              ),
        ),
      ),
    ).pipe(Effect.map(HttpServerResponse.setHeader("cache-control", "no-store"))),
  );

export const layerWithOptions = (options?: SshIdentitiesServiceOptions) =>
  Layer.unwrap(
    Effect.map(makeSshIdentitiesService(options), (service) =>
      Layer.mergeAll(
        route("GET", "/api/ssh-identities", 200, (owner, config) =>
          Effect.map(service.list(owner.ownerKey), (entries) => ({
            ownerEmail: owner.ownerEmail,
            webEditorUrl: config.webEditorUrl,
            entries,
          })),
        ),
        route("POST", "/api/ssh-identities/github", 201, ({ ownerKey }, { authorizedKeysPath }) =>
          readBody(AddGitHubBody, "Request body must include a username string.").pipe(
            Effect.flatMap((body) =>
              service.addGitHub(ownerKey, body.username, authorizedKeysPath),
            ),
            Effect.map((entry) => ({ entry })),
          ),
        ),
        route(
          "POST",
          "/api/ssh-identities/public-key",
          201,
          ({ ownerKey }, { authorizedKeysPath }) =>
            readBody(AddPublicKeyBody, "Request body must include a publicKey string.").pipe(
              Effect.flatMap((body) =>
                service.addPublicKey(ownerKey, body.publicKey, body.label, authorizedKeysPath),
              ),
              Effect.map((entry) => ({ entry })),
            ),
        ),
        route("DELETE", "/api/ssh-identities/:id", 200, ({ ownerKey }, { authorizedKeysPath }) =>
          Effect.flatMap(entryId, (id) => service.deleteEntry(ownerKey, id, authorizedKeysPath)),
        ),
        route(
          "POST",
          "/api/ssh-identities/:id/refresh",
          200,
          ({ ownerKey }, { authorizedKeysPath }) =>
            entryId.pipe(
              Effect.flatMap((id) => service.refreshGitHub(ownerKey, id, authorizedKeysPath)),
              Effect.map((entry) => ({ entry })),
            ),
        ),
      ),
    ),
  );

export const layer = layerWithOptions();
