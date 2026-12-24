import {
  EnvironmentAuthInvalidError,
  EnvironmentOperationForbiddenError,
} from "@t3tools/contracts/environmentHttp";
import { EnvironmentScopeRequiredError } from "@t3tools/contracts/environmentConnectHttp";
import {
  VOICE_TURN_ENDPOINT_HTTP_PATH,
  VOICE_TURN_ENDPOINT_PREPARE_HTTP_PATH,
  VOICE_VAD_MODEL_HTTP_PATH,
  VoiceTurnEndpointErrorResponse,
  VoiceTurnEndpointPrepareResult,
  VoiceTurnEndpointResult,
} from "@t3tools/contracts/fork/voiceTurnEndpoint";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import type { PreparedConnection } from "../connection/model.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import type { RemoteEnvironmentRequestError } from "../rpc/http.ts";
import { executeAuthenticatedEnvironmentRawHttpRequest } from "../state/environmentHttpAuth.ts";

const PREPARE_TIMEOUT_MS = 160_000;
const DETECT_TIMEOUT_MS = 15_000;
const VAD_MODEL_TIMEOUT_MS = 160_000;

const decodeResult = Schema.decodeUnknownEffect(VoiceTurnEndpointResult);
const decodePrepare = Schema.decodeUnknownEffect(VoiceTurnEndpointPrepareResult);
const decodeError = Schema.decodeUnknownOption(VoiceTurnEndpointErrorResponse);
const decodeAuthInvalid = Schema.decodeUnknownOption(EnvironmentAuthInvalidError);
const decodeScopeRequired = Schema.decodeUnknownOption(EnvironmentScopeRequiredError);
const decodeOperationForbidden = Schema.decodeUnknownOption(EnvironmentOperationForbiddenError);

type VoicePreparedConnection = Pick<
  PreparedConnection,
  "environmentId" | "httpBaseUrl" | "httpAuthorization" | "target"
>;

export class VoiceTurnEndpointClientError extends Schema.TaggedError<VoiceTurnEndpointClientError>()(
  "VoiceTurnEndpointClientError",
  {
    message: Schema.String,
    status: Schema.optionalKey(Schema.Number),
    code: Schema.optionalKey(Schema.String),
    detail: Schema.optionalKey(Schema.String),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

type VoiceOutcome<A> =
  | { readonly _tag: "ok"; readonly value: A }
  | { readonly _tag: "error"; readonly error: VoiceTurnEndpointClientError };

function mapTransportError(cause: RemoteEnvironmentRequestError): VoiceTurnEndpointClientError {
  if (cause._tag === "EnvironmentAuthInvalidError") {
    return new VoiceTurnEndpointClientError({
      status: 401,
      code: cause.code,
      message: cause.message,
      cause,
    });
  }
  if (
    cause._tag === "EnvironmentScopeRequiredError" ||
    cause._tag === "EnvironmentOperationForbiddenError"
  ) {
    return new VoiceTurnEndpointClientError({
      status: 403,
      code: cause.code,
      message: cause.message,
      cause,
    });
  }
  return new VoiceTurnEndpointClientError({
    message: cause.message,
    cause,
  });
}

const executeVoiceRequest = Effect.fn("clientRuntime.fork.voiceTurnEndpoint.executeVoiceRequest")(
  function* <A>(input: {
    readonly prepared: VoicePreparedConnection;
    readonly method: "GET" | "POST";
    readonly path: string;
    readonly timeoutMs: number;
    readonly body?: { readonly bytes: Uint8Array; readonly contentType: string };
    readonly canSend?: () => boolean;
    readonly parse: (
      response: HttpClientResponse.HttpClientResponse,
    ) => Effect.Effect<VoiceOutcome<A>>;
  }): Effect.fn.Return<A, VoiceTurnEndpointClientError, HttpClient.HttpClient> {
    const httpClient = yield* HttpClient.HttpClient;
    const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
    const remoteAuthorization = yield* Effect.serviceOption(
      RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
    );

    const outcome = yield* executeAuthenticatedEnvironmentRawHttpRequest({
      prepared: input.prepared,
      signer,
      remoteAuthorization,
      method: input.method,
      path: input.path,
      timeoutMs: input.timeoutMs,
      requestInit: { redirect: "error" },
      request: Effect.fnUntraced(function* ({ url, headers }) {
        if (input.canSend?.() === false) {
          return yield* Effect.interrupt;
        }
        let req = input.method === "GET" ? HttpClientRequest.get(url) : HttpClientRequest.post(url);
        if (headers.authorization !== undefined) {
          req = HttpClientRequest.setHeader(req, "authorization", headers.authorization);
        }
        if (headers.dpop !== undefined) {
          req = HttpClientRequest.setHeader(req, "dpop", headers.dpop);
        }
        if (input.body !== undefined) {
          req = HttpClientRequest.setBody(
            req,
            HttpBody.uint8Array(input.body.bytes, input.body.contentType),
          );
        }
        const res = yield* httpClient.execute(req);
        if (res.status < 200 || res.status >= 300) {
          const json = yield* res.json.pipe(Effect.orElseSucceed(() => undefined));
          if (res.status === 401) {
            const authError = decodeAuthInvalid(json);
            if (Option.isSome(authError)) return yield* authError.value;
          } else if (res.status === 403) {
            const scopeError = decodeScopeRequired(json);
            if (Option.isSome(scopeError)) return yield* scopeError.value;
            const forbiddenError = decodeOperationForbidden(json);
            if (Option.isSome(forbiddenError)) return yield* forbiddenError.value;
          }
          const decoded = decodeError(json);
          if (Option.isSome(decoded)) {
            return {
              _tag: "error",
              error: new VoiceTurnEndpointClientError({
                status: res.status,
                code: decoded.value.code,
                message: decoded.value.detail
                  ? `${decoded.value.message} ${decoded.value.detail}`
                  : decoded.value.message,
                ...(decoded.value.detail === undefined ? {} : { detail: decoded.value.detail }),
              }),
            } satisfies VoiceOutcome<A>;
          }
          return {
            _tag: "error",
            error: new VoiceTurnEndpointClientError({
              status: res.status,
              message: `Voice request failed with HTTP ${res.status}.`,
            }),
          } satisfies VoiceOutcome<A>;
        }
        return yield* input.parse(res);
      }),
    }).pipe(Effect.mapError(mapTransportError));

    if (outcome._tag === "error") return yield* outcome.error;
    return outcome.value;
  },
);

export const prepareEnvironmentVoiceTurnEndpoint = (
  prepared: VoicePreparedConnection,
): Effect.Effect<
  VoiceTurnEndpointPrepareResult,
  VoiceTurnEndpointClientError,
  HttpClient.HttpClient
> =>
  executeVoiceRequest({
    prepared,
    method: "POST",
    path: VOICE_TURN_ENDPOINT_PREPARE_HTTP_PATH,
    timeoutMs: PREPARE_TIMEOUT_MS,
    parse: (response) =>
      response.json.pipe(
        Effect.flatMap(decodePrepare),
        Effect.map((value): VoiceOutcome<VoiceTurnEndpointPrepareResult> => ({
          _tag: "ok",
          value,
        })),
        Effect.catch((cause) =>
          Effect.succeed<VoiceOutcome<VoiceTurnEndpointPrepareResult>>({
            _tag: "error",
            error: new VoiceTurnEndpointClientError({
              message: "Invalid response from voice turn-endpoint prepare.",
              cause,
            }),
          }),
        ),
      ),
  });

export const detectEnvironmentVoiceTurnEndpoint = (
  prepared: VoicePreparedConnection,
  audio: Uint8Array,
  contentType: "application/octet-stream" | "audio/wav" = "application/octet-stream",
  canSend?: () => boolean,
): Effect.Effect<VoiceTurnEndpointResult, VoiceTurnEndpointClientError, HttpClient.HttpClient> =>
  executeVoiceRequest({
    prepared,
    method: "POST",
    path: VOICE_TURN_ENDPOINT_HTTP_PATH,
    timeoutMs: DETECT_TIMEOUT_MS,
    body: { bytes: audio, contentType },
    ...(canSend ? { canSend } : {}),
    parse: (response) =>
      response.json.pipe(
        Effect.flatMap(decodeResult),
        Effect.map((value): VoiceOutcome<VoiceTurnEndpointResult> => ({ _tag: "ok", value })),
        Effect.catch((cause) =>
          Effect.succeed<VoiceOutcome<VoiceTurnEndpointResult>>({
            _tag: "error",
            error: new VoiceTurnEndpointClientError({
              message: "Invalid response from voice turn-endpoint detection.",
              cause,
            }),
          }),
        ),
      ),
  });

export const fetchEnvironmentVoiceVadModel = (
  prepared: VoicePreparedConnection,
): Effect.Effect<Uint8Array<ArrayBuffer>, VoiceTurnEndpointClientError, HttpClient.HttpClient> =>
  executeVoiceRequest({
    prepared,
    method: "GET",
    path: VOICE_VAD_MODEL_HTTP_PATH,
    timeoutMs: VAD_MODEL_TIMEOUT_MS,
    parse: Effect.fnUntraced(function* (response) {
      const contentType = response.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
      if (contentType !== "application/octet-stream") {
        return {
          _tag: "error",
          error: new VoiceTurnEndpointClientError({
            status: response.status,
            message: "Unexpected content type for voice VAD model.",
          }),
        } satisfies VoiceOutcome<Uint8Array<ArrayBuffer>>;
      }
      return yield* response.arrayBuffer.pipe(
        Effect.map((buffer): VoiceOutcome<Uint8Array<ArrayBuffer>> => {
          const bytes = new Uint8Array(buffer);
          if (bytes.byteLength === 0) {
            return {
              _tag: "error",
              error: new VoiceTurnEndpointClientError({
                status: response.status,
                message: "Voice VAD model response was empty.",
              }),
            };
          }
          return { _tag: "ok", value: bytes };
        }),
        Effect.catch((cause) =>
          Effect.succeed<VoiceOutcome<Uint8Array<ArrayBuffer>>>({
            _tag: "error",
            error: new VoiceTurnEndpointClientError({
              message: "Could not read voice VAD model bytes.",
              cause,
            }),
          }),
        ),
      );
    }),
  });
