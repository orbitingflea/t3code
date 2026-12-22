import {
  EnvironmentAuthInvalidError,
  VOICE_TURN_ENDPOINT_HTTP_PATH,
  VOICE_TURN_ENDPOINT_PREPARE_HTTP_PATH,
  VOICE_VAD_MODEL_HTTP_PATH,
  VoiceTurnEndpointErrorResponse,
  VoiceTurnEndpointPrepareResult,
  VoiceTurnEndpointResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpBody, HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import type { PreparedConnection } from "../connection/model.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import { executeAuthenticatedEnvironmentRawHttpRequest } from "../state/environmentHttpAuth.ts";

const PREPARE_TIMEOUT_MS = 130_000;
const DETECT_TIMEOUT_MS = 15_000;
const VAD_MODEL_TIMEOUT_MS = 130_000;

const decodeResult = Schema.decodeUnknownEffect(VoiceTurnEndpointResult);
const decodePrepare = Schema.decodeUnknownEffect(VoiceTurnEndpointPrepareResult);
const decodeError = Schema.decodeUnknownOption(VoiceTurnEndpointErrorResponse);
const decodeAuthInvalid = Schema.decodeUnknownOption(EnvironmentAuthInvalidError);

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

const executeVoiceRequest = Effect.fn("clientRuntime.fork.voiceTurnEndpoint.executeVoiceRequest")(
  function* <A>(input: {
    readonly prepared: VoicePreparedConnection;
    readonly method: "GET" | "POST";
    readonly path: string;
    readonly timeoutMs: number;
    readonly body?: { readonly bytes: Uint8Array; readonly contentType: string };
    readonly parse: (
      response: HttpClientResponse.HttpClientResponse,
    ) => Effect.Effect<A, VoiceTurnEndpointClientError>;
  }): Effect.fn.Return<A, VoiceTurnEndpointClientError, HttpClient.HttpClient> {
    const httpClient = yield* HttpClient.HttpClient;
    const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
    const remoteAuthorization = yield* Effect.serviceOption(
      RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
    );

    const response = yield* executeAuthenticatedEnvironmentRawHttpRequest({
      prepared: input.prepared,
      signer,
      remoteAuthorization,
      method: input.method,
      path: input.path,
      timeoutMs: input.timeoutMs,
      requestInit: { redirect: "error" },
      request: Effect.fnUntraced(function* ({ url, headers }) {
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
        if (res.status === 401) {
          const json = yield* res.json.pipe(Effect.orElseSucceed(() => undefined));
          const authError = decodeAuthInvalid(json);
          if (Option.isSome(authError)) return yield* authError.value;
        }
        return res;
      }),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new VoiceTurnEndpointClientError({
            message: cause.message,
            cause,
          }),
      ),
    );

    if (response.status < 200 || response.status >= 300) {
      const json = yield* response.json.pipe(Effect.orElseSucceed(() => undefined));
      const decoded = decodeError(json);
      if (Option.isSome(decoded)) {
        return yield* new VoiceTurnEndpointClientError({
          status: response.status,
          code: decoded.value.code,
          message: decoded.value.detail
            ? `${decoded.value.message} ${decoded.value.detail}`
            : decoded.value.message,
          ...(decoded.value.detail === undefined ? {} : { detail: decoded.value.detail }),
        });
      }
      return yield* new VoiceTurnEndpointClientError({
        status: response.status,
        message: `Voice request failed with HTTP ${response.status}.`,
      });
    }

    return yield* input.parse(response);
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
        Effect.mapError(
          (cause) =>
            new VoiceTurnEndpointClientError({
              message: "Invalid response from voice turn-endpoint prepare.",
              cause,
            }),
        ),
      ),
  });

export const detectEnvironmentVoiceTurnEndpoint = (
  prepared: VoicePreparedConnection,
  audio: Uint8Array,
  contentType: "application/octet-stream" | "audio/wav" = "application/octet-stream",
): Effect.Effect<VoiceTurnEndpointResult, VoiceTurnEndpointClientError, HttpClient.HttpClient> =>
  executeVoiceRequest({
    prepared,
    method: "POST",
    path: VOICE_TURN_ENDPOINT_HTTP_PATH,
    timeoutMs: DETECT_TIMEOUT_MS,
    body: { bytes: audio, contentType },
    parse: (response) =>
      response.json.pipe(
        Effect.flatMap(decodeResult),
        Effect.mapError(
          (cause) =>
            new VoiceTurnEndpointClientError({
              message: "Invalid response from voice turn-endpoint detection.",
              cause,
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
    parse: (response) =>
      response.arrayBuffer.pipe(
        Effect.map((buffer) => new Uint8Array(buffer)),
        Effect.mapError(
          (cause) =>
            new VoiceTurnEndpointClientError({
              message: "Could not read voice VAD model bytes.",
              cause,
            }),
        ),
      ),
  });
