import { CloudSpeechApiKey } from "@t3tools/contracts/speech";
import {
  OPENAI_REALTIME_TTS_DEFAULT_MODEL,
  OPENAI_REALTIME_TTS_DEFAULT_VOICE,
  OPENAI_REALTIME_TTS_MODELS,
  OPENAI_REALTIME_TTS_VOICE_NAMES,
  OPENAI_REALTIME_TTS_VOICES,
} from "@t3tools/contracts/fork/cloudSpeechSynthesis";
import {
  type SpeechSynthesisCatalog,
  SpeechSynthesisError,
  type SpeechSynthesisRequest,
} from "@t3tools/contracts/readAloud";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { SpeechSynthesisPart } from "../../speech/CloudSpeech.ts";
import { MAX_SYNTHESIS_BYTES, streamingMp3Encoder } from "../../speech/synthesisAudio.ts";
import type { SynthesisBackend, SynthesisBackendHelpers } from "./forkCloudSpeechBackends.ts";

const OPENAI_REALTIME_URL = "wss://api.openai.com/v1/realtime";
const OPENAI_REALTIME_SAMPLE_RATE = 24_000;
const ALLOWED_MODELS = new Set<string>(OPENAI_REALTIME_TTS_MODELS.map((model) => model.id));
const isApiKey = Schema.is(CloudSpeechApiKey);
const WS_SUBPROTOCOL_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const OPENAI_REALTIME_INSTRUCTIONS =
  "You are a verbatim text-to-speech reader. Read the user's provided text aloud naturally and fluently in its original language, preserving mixed-language terms cleanly. Do not add introductions, commentary, summaries, or answers. Speak only the provided text.";

export interface OpenAiRealtimeSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
  addEventListener(
    type: "close",
    listener: (event: { readonly code?: number; readonly reason?: string }) => void,
  ): void;
}

export const OpenAiRealtimeWebSocketFactory = Context.Reference<
  (url: string, protocols: ReadonlyArray<string>) => OpenAiRealtimeSocketLike
>("t3/fork/speechSynthesis/OpenAiRealtimeWebSocketFactory", {
  defaultValue: () => (url, protocols) => new WebSocket(url, [...protocols]),
});

const RealtimeEventSchema = Schema.Struct({
  type: Schema.String,
  delta: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(
    Schema.Struct({
      code: Schema.optionalKey(Schema.NullOr(Schema.String)),
      type: Schema.optionalKey(Schema.NullOr(Schema.String)),
      message: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
  response: Schema.optionalKey(
    Schema.Struct({
      status: Schema.optionalKey(Schema.NullOr(Schema.String)),
      status_details: Schema.optionalKey(
        Schema.NullOr(
          Schema.Struct({
            error: Schema.optionalKey(
              Schema.NullOr(
                Schema.Struct({
                  code: Schema.optionalKey(Schema.NullOr(Schema.String)),
                  type: Schema.optionalKey(Schema.NullOr(Schema.String)),
                  message: Schema.optionalKey(Schema.NullOr(Schema.String)),
                }),
              ),
            ),
          }),
        ),
      ),
    }),
  ),
});
const decodeRealtimeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(RealtimeEventSchema));

function mapRealtimeErrorReason(details?: {
  readonly code?: string | null | undefined;
  readonly type?: string | null | undefined;
  readonly message?: string | null | undefined;
}): SpeechSynthesisError["reason"] {
  const code = details?.code?.toLowerCase() ?? "";
  const type = details?.type?.toLowerCase() ?? "";
  const message = details?.message?.toLowerCase() ?? "";
  if (
    code === "invalid_api_key" ||
    type === "authentication_error" ||
    message.includes("401") ||
    message.includes("403") ||
    message.includes("invalid api key")
  ) {
    return "rejected-key";
  }
  if (
    code === "rate_limit_exceeded" ||
    code === "insufficient_quota" ||
    type === "rate_limit_error" ||
    message.includes("429") ||
    message.includes("rate limit")
  ) {
    return "rate-limit";
  }
  if (code === "model_not_found" || message.includes("model_not_found")) {
    return "model-unavailable";
  }
  return "unavailable";
}

function mapCloseReason(code?: number, reason?: string): SpeechSynthesisError["reason"] {
  const lowered = reason?.toLowerCase() ?? "";
  if (
    code === 4001 ||
    lowered.includes("401") ||
    lowered.includes("403") ||
    lowered.includes("auth")
  ) {
    return "rejected-key";
  }
  if (lowered.includes("429") || lowered.includes("rate limit")) {
    return "rate-limit";
  }
  return "unavailable";
}

const OPENAI_REALTIME_BASE_CATALOG: Omit<SpeechSynthesisCatalog, "models" | "error"> = {
  defaultModel: OPENAI_REALTIME_TTS_DEFAULT_MODEL,
  apiKeyProvider: "openai",
  supportsModelSelection: true,
  supportsVoiceSelection: true,
  speedAppliedByProvider: true,
};

const CATALOG_MODELS: SpeechSynthesisCatalog["models"] = OPENAI_REALTIME_TTS_MODELS.map(
  (model) => ({
    id: model.id,
    name: model.name,
    description: model.description,
    recommended: model.recommended,
    voices: [...OPENAI_REALTIME_TTS_VOICES],
    voiceNames: OPENAI_REALTIME_TTS_VOICE_NAMES,
  }),
);

export const makeOpenAiRealtimeTts = Effect.fn("OpenAiRealtimeTts.make")(function* (
  helpers: SynthesisBackendHelpers,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const openSocket = yield* OpenAiRealtimeWebSocketFactory;

  const hostFallbackKey = Effect.fn("OpenAiRealtimeTts.hostFallbackKey")(function* () {
    const environment = yield* HostProcess.Environment;
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const envKey = environment.OPENAI_API_KEY?.trim();
    if (envKey && isApiKey(envKey)) return envKey;
    const xdgConfigHome = environment.XDG_CONFIG_HOME?.trim();
    const configDir = xdgConfigHome || path.join(homeDirectory, ".config");
    const keyPath = path.join(configDir, "openai", "api-key");
    const fileContent = yield* fileSystem
      .readFileString(keyPath)
      .pipe(Effect.orElseSucceed(() => ""));
    const trimmed = fileContent.trim();
    return trimmed && isApiKey(trimmed) ? trimmed : undefined;
  });

  const resolveKey = Effect.fn("OpenAiRealtimeTts.resolveKey")(function* () {
    const configured = yield* helpers.resolveOptionalKey("openai", "openai-realtime");
    if (configured) return configured;
    const fallback = yield* hostFallbackKey();
    if (fallback) return fallback;
    return yield* new SpeechSynthesisError({
      provider: "openai-realtime",
      reason: "missing-key",
    });
  });

  const resolveCatalog: Effect.Effect<
    SpeechSynthesisCatalog,
    SpeechSynthesisError | ServerSettingsError
  > = Effect.gen(function* () {
    const hostAuthAvailable = Boolean(yield* hostFallbackKey());
    return {
      ...OPENAI_REALTIME_BASE_CATALOG,
      hostAuthAvailable,
      models: CATALOG_MODELS,
    };
  }).pipe(Effect.withSpan("OpenAiRealtimeTts.catalog"));

  const streamPiece = Effect.fn("OpenAiRealtimeTts.streamPiece")(function* (
    input: SpeechSynthesisRequest,
  ) {
    const model = input.model || OPENAI_REALTIME_TTS_DEFAULT_MODEL;
    if (!ALLOWED_MODELS.has(model)) {
      return yield* new SpeechSynthesisError({
        provider: "openai-realtime",
        reason: "model-unavailable",
      });
    }
    const voice = input.voice || OPENAI_REALTIME_TTS_DEFAULT_VOICE;
    const speed = Math.min(1.5, Math.max(0.25, input.speed));
    const url = `${OPENAI_REALTIME_URL}?model=${encodeURIComponent(model)}`;

    return Stream.unwrap(
      Effect.gen(function* () {
        const key = yield* resolveKey();
        if (!WS_SUBPROTOCOL_TOKEN.test(key)) {
          return yield* new SpeechSynthesisError({
            provider: "openai-realtime",
            reason: "rejected-key",
          });
        }
        const encoder = yield* Effect.promise(() =>
          streamingMp3Encoder(OPENAI_REALTIME_SAMPLE_RATE, 1),
        );

        return Stream.callback<SpeechSynthesisPart, SpeechSynthesisError>((queue) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              let socket: OpenAiRealtimeSocketLike | undefined;
              let settled = false;
              let size = 0;
              let seconds = 0;

              const closeQuietly = () => {
                try {
                  if (socket && (socket.readyState === 0 || socket.readyState === 1)) {
                    socket.close();
                  }
                } catch {
                  // Ignore socket close failures during teardown.
                }
              };

              const fail = (reason: SpeechSynthesisError["reason"], cause?: unknown) => {
                if (settled) return;
                settled = true;
                Queue.failCauseUnsafe(
                  queue,
                  Cause.fail(
                    new SpeechSynthesisError({ provider: "openai-realtime", reason, cause }),
                  ),
                );
                closeQuietly();
              };

              const finish = () => {
                if (settled) return;
                settled = true;
                const tail = encoder.flush();
                if (tail.length) Queue.offerUnsafe(queue, tail);
                Queue.endUnsafe(queue);
                closeQuietly();
              };

              try {
                socket = openSocket(url, ["realtime", `openai-insecure-api-key.${key}`]);
              } catch (cause) {
                fail("rejected-key", cause);
                return { closeQuietly };
              }

              socket.addEventListener("open", () => {
                if (settled || !socket) return;
                try {
                  socket.send(
                    JSON.stringify({
                      type: "session.update",
                      session: {
                        type: "realtime",
                        output_modalities: ["audio"],
                        instructions: OPENAI_REALTIME_INSTRUCTIONS,
                        audio: {
                          output: {
                            voice,
                            speed,
                            format: { type: "audio/pcm", rate: OPENAI_REALTIME_SAMPLE_RATE },
                          },
                        },
                      },
                    }),
                  );
                  socket.send(
                    JSON.stringify({
                      type: "conversation.item.create",
                      item: {
                        type: "message",
                        role: "user",
                        content: [{ type: "input_text", text: input.text }],
                      },
                    }),
                  );
                  socket.send(JSON.stringify({ type: "response.create" }));
                } catch (cause) {
                  fail("unavailable", cause);
                }
              });

              socket.addEventListener("message", (event) => {
                if (settled) return;
                const raw =
                  typeof event.data === "string"
                    ? event.data
                    : event.data instanceof Uint8Array
                      ? new TextDecoder().decode(event.data)
                      : String(event.data ?? "");
                const parsed = decodeRealtimeEvent(raw);
                if (parsed._tag === "None") return;
                const payload = parsed.value;

                if (
                  (payload.type === "response.output_audio.delta" ||
                    payload.type === "response.audio.delta") &&
                  payload.delta
                ) {
                  const bytes = Buffer.from(payload.delta, "base64");
                  size += bytes.byteLength;
                  if (size > MAX_SYNTHESIS_BYTES) {
                    fail("unavailable");
                    return;
                  }
                  const { pcm, mp3 } = encoder.push(bytes);
                  if (pcm.length) {
                    Queue.offerUnsafe(queue, {
                      pcm,
                      rate: OPENAI_REALTIME_SAMPLE_RATE,
                      startSeconds: seconds,
                      span: { start: 0, end: input.text.length },
                    });
                    seconds += pcm.length / OPENAI_REALTIME_SAMPLE_RATE;
                  }
                  if (mp3.length) Queue.offerUnsafe(queue, mp3);
                  return;
                }

                if (payload.type === "error") {
                  fail(mapRealtimeErrorReason(payload.error), payload.error);
                  return;
                }

                if (payload.type === "response.done") {
                  const status = payload.response?.status;
                  if (status && status !== "completed") {
                    const details = payload.response?.status_details?.error ?? undefined;
                    fail(mapRealtimeErrorReason(details), details ?? status);
                    return;
                  }
                  finish();
                }
              });

              socket.addEventListener("error", (event) => {
                const message =
                  event && typeof event === "object" && "message" in event
                    ? String((event as { message: unknown }).message)
                    : "";
                fail(mapRealtimeErrorReason({ message }), event);
              });

              socket.addEventListener("close", (event) => {
                if (!settled) fail(mapCloseReason(event.code, event.reason));
              });

              return { closeQuietly };
            }),
            ({ closeQuietly }) => Effect.sync(closeQuietly),
          ),
        );
      }),
    );
  });

  const backend: SynthesisBackend = {
    catalog: OPENAI_REALTIME_BASE_CATALOG,
    resolveCatalog,
    streamPiece,
  };
  return backend;
});
