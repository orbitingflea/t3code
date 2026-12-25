import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  VOICE_TURN_ENDPOINT_HTTP_PATH,
  VOICE_TURN_ENDPOINT_MAX_BODY_BYTES,
  VOICE_TURN_ENDPOINT_PREPARE_HTTP_PATH,
  VOICE_TURN_ENDPOINT_SAMPLE_RATE,
  VOICE_VAD_MODEL_HTTP_PATH,
  type VoiceTurnEndpointErrorResponse,
  type VoiceTurnEndpointPrepareResult,
} from "@t3tools/contracts/fork/voiceTurnEndpoint";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as SpeechModelStore from "../../speech/SpeechModelStore.ts";
import { withAuthenticatedRawRoute } from "../authenticatedRoute.ts";
import { readPcm16Wav } from "../pcm16Wav.ts";
import * as SmartTurnService from "./SmartTurnService.ts";

class InvalidTurnAudioError extends Schema.TaggedError<InvalidTurnAudioError>()(
  "InvalidTurnAudioError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

const NO_STORE = { "cache-control": "no-store" } as const;
const VAD_MODEL_HEADERS = {
  "cache-control": "private, max-age=86400, immutable",
  "content-type": "application/octet-stream",
} as const;

const errorResponse = (
  status: number,
  body: VoiceTurnEndpointErrorResponse,
): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: NO_STORE });

const mapSmartTurnErrors = <R>(
  effect: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    InvalidTurnAudioError | SmartTurnService.SmartTurnError,
    R
  >,
) =>
  effect.pipe(
    Effect.catchTags({
      InvalidTurnAudioError: (error) =>
        Effect.succeed(
          errorResponse(400, {
            code: "invalid_audio",
            message: error.message,
          }),
        ),
      SmartTurnModelDownloadError: (error) =>
        Effect.logWarning(
          error.model === "silero-vad"
            ? "Silero VAD model download failed"
            : "Smart Turn model download failed",
          { cause: error.cause },
        ).pipe(
          Effect.as(
            (() => {
              const detail = SpeechModelStore.describeSpeechModelDownloadFailure(error.cause);
              return errorResponse(503, {
                code: "model_download_failed",
                message: error.message,
                ...(detail === undefined ? {} : { detail }),
              });
            })(),
          ),
        ),
      SmartTurnInferenceError: (error) =>
        Effect.logWarning("Smart Turn inference failed", {
          stage: error.stage,
          cause: error.cause,
        }).pipe(
          Effect.as(
            errorResponse(500, {
              code: "inference_failed",
              message: error.message,
            }),
          ),
        ),
    }),
  );

const readTurnAudio = Effect.fn("VoiceTurnEndpointHttp.readTurnAudio")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const buffer = yield* request.arrayBuffer.pipe(
    Effect.provideService(
      HttpServerRequest.MaxBodySize,
      ByteSize.bytes(VOICE_TURN_ENDPOINT_MAX_BODY_BYTES),
    ),
    Effect.tapError((cause) =>
      Effect.logDebug("Rejected invalid voice turn-endpoint body", { cause }),
    ),
    Effect.mapError(
      () =>
        new InvalidTurnAudioError({
          reason: "Audio payload could not be read or exceeds the maximum allowed size.",
        }),
    ),
  );
  const wav = readPcm16Wav(new Uint8Array(buffer));
  if (!wav.ok) return yield* new InvalidTurnAudioError({ reason: wav.reason });
  if (wav.channels !== 1 || wav.sampleRate !== VOICE_TURN_ENDPOINT_SAMPLE_RATE) {
    return yield* new InvalidTurnAudioError({
      reason: `WAV audio must be ${VOICE_TURN_ENDPOINT_SAMPLE_RATE} Hz mono.`,
    });
  }
  const { s16le } = wav;
  const view = new DataView(s16le.buffer, s16le.byteOffset, s16le.byteLength);
  return Float32Array.from(
    { length: s16le.byteLength / 2 },
    (_, index) => view.getInt16(index * 2, true) / 32_768,
  );
});

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const smartTurn = yield* SmartTurnService.SmartTurnService;

    return Layer.mergeAll(
      HttpRouter.add(
        "POST",
        VOICE_TURN_ENDPOINT_HTTP_PATH,
        withAuthenticatedRawRoute(AuthOrchestrationOperateScope, () =>
          Effect.gen(function* () {
            const audio = yield* readTurnAudio();
            const result = yield* smartTurn.detectEndOfTurn(audio);
            return HttpServerResponse.jsonUnsafe(result, { status: 200, headers: NO_STORE });
          }).pipe(mapSmartTurnErrors),
        ),
      ),
      HttpRouter.add(
        "POST",
        VOICE_TURN_ENDPOINT_PREPARE_HTTP_PATH,
        withAuthenticatedRawRoute(AuthOrchestrationOperateScope, () =>
          smartTurn.prepare.pipe(
            Effect.map(() => {
              const payload: VoiceTurnEndpointPrepareResult = {
                ready: true,
                earlyChunkSupported: true,
              };
              return HttpServerResponse.jsonUnsafe(payload, { status: 200, headers: NO_STORE });
            }),
            mapSmartTurnErrors,
          ),
        ),
      ),
      HttpRouter.add(
        "GET",
        VOICE_VAD_MODEL_HTTP_PATH,
        withAuthenticatedRawRoute(AuthOrchestrationOperateScope, () =>
          smartTurn.readVadModel.pipe(
            Effect.map((bytes) =>
              HttpServerResponse.uint8Array(bytes, { status: 200, headers: VAD_MODEL_HEADERS }),
            ),
            mapSmartTurnErrors,
          ),
        ),
      ),
    );
  }),
);
