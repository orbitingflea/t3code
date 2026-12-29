import {
  OPENAI_REALTIME_TTS_DEFAULT_MODEL,
  OPENAI_REALTIME_TTS_DEFAULT_VOICE,
  OPENAI_REALTIME_TTS_MODELS,
  OPENAI_REALTIME_TTS_VOICE_NAMES,
  OPENAI_REALTIME_TTS_VOICES,
} from "@t3tools/contracts/fork/cloudSpeechSynthesis";
import { SpeechSynthesisError, type SpeechSynthesisRequest } from "@t3tools/contracts/readAloud";
import { CloudSpeechApiKey } from "@t3tools/contracts/speech";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { PcmSynthesisBackend, SynthesisBackendHelpers } from "./forkCloudSpeechBackends.ts";

const OPENAI_REALTIME_URL = "wss://api.openai.com/v1/realtime";
const isApiKey = Schema.is(CloudSpeechApiKey);

const OPENAI_REALTIME_INSTRUCTIONS =
  "You are a verbatim text-to-speech reader. Read the user's provided text aloud naturally and fluently in its original language, preserving mixed-language terms cleanly. Do not add introductions, commentary, summaries, or answers. Speak only the provided text.";

export interface OpenAiRealtimeSocketLike {
  send(data: string): void;
  close(): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
  addEventListener(type: "close", listener: (event: { readonly reason: string }) => void): void;
}

export const OpenAiRealtimeWebSocketFactory = Context.Reference<
  (url: string, headers: Readonly<Record<string, string>>) => OpenAiRealtimeSocketLike
>("t3/fork/speechSynthesis/OpenAiRealtimeWebSocketFactory", {
  defaultValue: () => (url, headers) => new WebSocket(url, { headers }),
});

const RealtimeErrorDetails = Schema.Struct({
  code: Schema.optionalKey(Schema.NullOr(Schema.String)),
  type: Schema.optionalKey(Schema.NullOr(Schema.String)),
  message: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const RealtimeEvent = Schema.Struct({
  type: Schema.String,
  delta: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(RealtimeErrorDetails),
  response: Schema.optionalKey(
    Schema.Struct({
      status: Schema.optionalKey(Schema.NullOr(Schema.String)),
      status_details: Schema.optionalKey(
        Schema.NullOr(
          Schema.Struct({ error: Schema.optionalKey(Schema.NullOr(RealtimeErrorDetails)) }),
        ),
      ),
    }),
  ),
});
const decodeRealtimeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(RealtimeEvent));

/** A failure as OpenAI words it: an error's code, type and message, or why the socket closed. */
function realtimeError(cause: unknown, ...details: ReadonlyArray<string | null | undefined>) {
  const text = details.join(" ").toLowerCase();
  const reason = /invalid_api_key|invalid api key|authentication_error|\b40[13]\b/.test(text)
    ? "rejected-key"
    : /rate[ _]limit|insufficient_quota|\b429\b/.test(text)
      ? "rate-limit"
      : text.includes("model_not_found")
        ? "model-unavailable"
        : "unavailable";
  return new SpeechSynthesisError({ provider: "openai-realtime", reason, cause });
}

export const makeOpenAiRealtimeTts = Effect.fn("OpenAiRealtimeTts.make")(function* (
  helpers: SynthesisBackendHelpers,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const openSocket = yield* OpenAiRealtimeWebSocketFactory;

  const hostKey = Effect.fn("OpenAiRealtimeTts.hostKey")(function* () {
    if (!helpers.hostCredentialsAllowed("openai")) return undefined;
    const environment = yield* HostProcess.Environment;
    const environmentKey = environment.OPENAI_API_KEY?.trim();
    if (isApiKey(environmentKey)) return environmentKey;
    const configDirectory =
      environment.XDG_CONFIG_HOME?.trim() || path.join(yield* HostProcess.HomeDirectory, ".config");
    const fileKey = yield* fileSystem
      .readFileString(path.join(configDirectory, "openai", "api-key"))
      .pipe(
        Effect.map((content) => content.trim()),
        Effect.orElseSucceed(() => ""),
      );
    return isApiKey(fileKey) ? fileKey : undefined;
  });

  const models = Effect.gen(function* () {
    const key = yield* hostKey();
    if (
      key === undefined &&
      !helpers.hostCredentialsAllowed("openai") &&
      !(yield* helpers.hasConfiguredKey("openai"))
    ) {
      return yield* new SpeechSynthesisError({
        provider: "openai-realtime",
        reason: "policy-blocked",
      });
    }
    return {
      hostAuthAvailable: key !== undefined,
      models: OPENAI_REALTIME_TTS_MODELS.map((model) => ({
        ...model,
        voices: [...OPENAI_REALTIME_TTS_VOICES],
        voiceNames: OPENAI_REALTIME_TTS_VOICE_NAMES,
      })),
    };
  });

  const speak = Effect.fn("OpenAiRealtimeTts.speak")(function* (input: SpeechSynthesisRequest) {
    const model = input.model || OPENAI_REALTIME_TTS_DEFAULT_MODEL;
    if (!OPENAI_REALTIME_TTS_MODELS.some(({ id }) => id === model))
      return yield* new SpeechSynthesisError({
        provider: "openai-realtime",
        reason: "model-unavailable",
      });
    const key =
      (yield* helpers.resolveOptionalKey("openai", "openai-realtime")) ?? (yield* hostKey());
    if (!key)
      return yield* new SpeechSynthesisError({
        provider: "openai-realtime",
        reason: helpers.hostCredentialsAllowed("openai") ? "missing-key" : "policy-blocked",
      });
    const requests = [
      {
        type: "session.update",
        session: {
          type: "realtime",
          output_modalities: ["audio"],
          instructions: OPENAI_REALTIME_INSTRUCTIONS,
          audio: {
            output: {
              voice: input.voice || OPENAI_REALTIME_TTS_DEFAULT_VOICE,
              speed: Math.min(1.5, Math.max(0.25, input.speed)),
              format: { type: "audio/pcm", rate: helpers.sampleRate },
            },
          },
        },
      },
      {
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: input.text }],
        },
      },
      { type: "response.create" },
    ];

    // A queue that ended or failed ignores later events, so the first outcome wins.
    return Stream.callback<Uint8Array, SpeechSynthesisError>((queue) => {
      const fail = (error: SpeechSynthesisError) => Queue.failCauseUnsafe(queue, Cause.fail(error));
      return Effect.acquireRelease(
        Effect.sync(() => {
          const socket = openSocket(`${OPENAI_REALTIME_URL}?model=${encodeURIComponent(model)}`, {
            Authorization: `Bearer ${key}`,
          });
          socket.addEventListener("open", () => {
            for (const request of requests) socket.send(JSON.stringify(request));
          });
          socket.addEventListener("message", ({ data }) => {
            const event = Option.getOrUndefined(decodeRealtimeEvent(data));
            if (event?.type === "response.output_audio.delta" && event.delta) {
              Queue.offerUnsafe(queue, Buffer.from(event.delta, "base64"));
            } else if (event?.type === "error") {
              const { code, type, message } = event.error ?? {};
              fail(realtimeError(event.error, code, type, message));
            } else if (event?.type === "response.done") {
              const status = event.response?.status;
              if (!status || status === "completed") Queue.endUnsafe(queue);
              else {
                const error = event.response?.status_details?.error;
                fail(realtimeError(error ?? status, error?.code, error?.type, error?.message));
              }
            }
          });
          socket.addEventListener("error", (event) =>
            fail(
              realtimeError(
                event,
                event instanceof Object && "message" in event ? String(event.message) : undefined,
              ),
            ),
          );
          socket.addEventListener("close", ({ reason }) => fail(realtimeError(reason, reason)));
          return socket;
        }),
        (socket) => Effect.sync(() => socket.close()),
      );
    });
  });

  return {
    catalog: {
      defaultModel: OPENAI_REALTIME_TTS_DEFAULT_MODEL,
      apiKeyProvider: "openai",
      hostAuthAvailable: false,
      supportsModelSelection: true,
      supportsVoiceSelection: true,
      speedAppliedByProvider: true,
    },
    models,
    speak: (input) => Stream.unwrap(speak(input)),
  } satisfies PcmSynthesisBackend;
});
