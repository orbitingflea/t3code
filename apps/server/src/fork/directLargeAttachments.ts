import { PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

import { isDirectRouteRequest, isTailscalePeerRequest } from "../auth/utils.ts";

const ALLOW_PUBLIC_DIRECT_UPLOADS_ENV = "T3CODE_ALLOW_PUBLIC_DIRECT_UPLOADS";

function isOptedInPublicDirectUpload(
  request: HttpServerRequest.HttpServerRequest,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return env[ALLOW_PUBLIC_DIRECT_UPLOADS_ENV] === "1" && request.headers["cf-ray"] === undefined;
}

export const allowsDirectLargeAttachmentUpload = Effect.fn(
  "directLargeAttachments.allowsDirectLargeAttachmentUpload",
)(function* (request: HttpServerRequest.HttpServerRequest) {
  if (isDirectRouteRequest(request)) return true;
  const env = yield* HostProcess.Environment;
  return isOptedInPublicDirectUpload(request, env);
});

export const resolveDirectFileAttachmentCapabilities = Effect.fn(
  "directLargeAttachments.resolveDirectFileAttachmentCapabilities",
)(function* (
  request: HttpServerRequest.HttpServerRequest,
): Effect.fn.Return<ExecutionEnvironmentCapabilities["fileAttachments"]> {
  if (isDirectRouteRequest(request)) {
    return {
      maxUploadBytes: PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
      ...(isTailscalePeerRequest(request) ? { tailscalePeer: true as const } : {}),
    };
  }
  const env = yield* HostProcess.Environment;
  if (!isOptedInPublicDirectUpload(request, env)) {
    return undefined;
  }
  return {
    maxUploadBytes: PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
    directUpload: true as const,
  };
});
