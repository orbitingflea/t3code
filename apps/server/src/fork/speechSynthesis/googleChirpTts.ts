import { CloudSpeechApiKey } from "@t3tools/contracts/speech";
import {
  GOOGLE_CHIRP_TTS_DEFAULT_VOICE,
  GOOGLE_CHIRP_TTS_MODEL_ID,
} from "@t3tools/contracts/fork/cloudSpeechSynthesis";
import {
  type SpeechSynthesisCatalog,
  SpeechSynthesisError,
  type SpeechSynthesisRequest,
} from "@t3tools/contracts/readAloud";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type { SpeechSynthesisPart } from "../../speech/CloudSpeech.ts";
import { MAX_SYNTHESIS_BYTES, streamingMp3Encoder } from "../../speech/synthesisAudio.ts";
import type { SynthesisBackend, SynthesisBackendHelpers } from "./forkCloudSpeechBackends.ts";
import {
  concatBytes,
  createGoogleChirpHttp2Transport,
  decodeStreamingSynthesizeResponseAudio,
  encodeStreamingSynthesizeRequests,
  GOOGLE_TTS_ORIGIN,
  GOOGLE_TTS_STREAMING_GRPC_PATH,
  GoogleChirpStreamingTransport,
  mapGrpcErrorReason,
  MAX_GRPC_FRAME_BYTES,
  type GoogleChirpStreamHandle,
} from "./googleChirpGrpc.ts";

const GOOGLE_TTS_VOICES_URL = `${GOOGLE_TTS_ORIGIN}/v1/voices`;
const GOOGLE_CHIRP_SAMPLE_RATE = 24_000;
const MAX_VOICES_CATALOG_BYTES = 2 * 1024 * 1024;
const GCLOUD_TOKEN_TTL_MS = 45 * 60 * 1000;
const CHIRP3_HD_VOICE_PATTERN = /^([a-z]{2,3}-[A-Za-z0-9-]+)-Chirp3-HD-([A-Za-z0-9_-]+)$/;
const isApiKey = Schema.is(CloudSpeechApiKey);
const isSynthesisError = Schema.is(SpeechSynthesisError);

const LANGUAGE_TO_CHIRP_LOCALE: Readonly<Record<string, string>> = {
  ar: "ar-XA",
  bg: "bg-BG",
  bn: "bn-IN",
  cmn: "cmn-CN",
  cs: "cs-CZ",
  da: "da-DK",
  de: "de-DE",
  el: "el-GR",
  en: "en-US",
  es: "es-ES",
  et: "et-EE",
  fi: "fi-FI",
  fr: "fr-FR",
  gu: "gu-IN",
  he: "he-IL",
  hi: "hi-IN",
  hr: "hr-HR",
  hu: "hu-HU",
  id: "id-ID",
  it: "it-IT",
  iw: "he-IL",
  ja: "ja-JP",
  kn: "kn-IN",
  ko: "ko-KR",
  lt: "lt-LT",
  lv: "lv-LV",
  ml: "ml-IN",
  mr: "mr-IN",
  nb: "nb-NO",
  nl: "nl-NL",
  no: "nb-NO",
  pl: "pl-PL",
  pt: "pt-BR",
  ro: "ro-RO",
  ru: "ru-RU",
  sk: "sk-SK",
  sl: "sl-SI",
  sr: "sr-RS",
  sv: "sv-SE",
  sw: "sw-KE",
  ta: "ta-IN",
  te: "te-IN",
  th: "th-TH",
  tr: "tr-TR",
  uk: "uk-UA",
  ur: "ur-IN",
  vi: "vi-VN",
  yue: "yue-HK",
  zh: "cmn-CN",
};

const VoicesResponseSchema = Schema.Struct({
  voices: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        languageCodes: Schema.Array(Schema.String),
        ssmlGender: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});
const decodeVoicesResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(VoicesResponseSchema),
);

export function resolveGoogleChirpVoice(
  voice: string,
  language: string,
  text: string,
  discoveredLocales?: ReadonlyMap<string, string>,
): { readonly languageCode: string; readonly name: string } {
  const trimmedVoice = voice.trim();
  const fullMatch = CHIRP3_HD_VOICE_PATTERN.exec(trimmedVoice);
  if (fullMatch) {
    return { languageCode: fullMatch[1]!, name: trimmedVoice };
  }
  const speaker = trimmedVoice || GOOGLE_CHIRP_TTS_DEFAULT_VOICE;
  const languageCode = resolveChirpLanguageCode(language, text, discoveredLocales);
  return { languageCode, name: `${languageCode}-Chirp3-HD-${speaker}` };
}

function resolveChirpLanguageCode(
  language: string,
  text: string,
  discoveredLocales?: ReadonlyMap<string, string>,
): string {
  const normalized = language.trim().replace("_", "-");
  if (normalized && normalized.toLowerCase() !== "auto") {
    const lower = normalized.toLowerCase();
    if (lower === "zh-cn" || lower === "zh-hans") return "cmn-CN";
    if (lower === "zh-tw" || lower === "zh-hant") return "cmn-TW";
    if (normalized.includes("-")) return normalized;
    const mapped = LANGUAGE_TO_CHIRP_LOCALE[lower] ?? discoveredLocales?.get(lower);
    if (mapped) return mapped;
  }
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return "ja-JP";
  if (/[\p{Script=Hangul}]/u.test(text)) return "ko-KR";
  if (/[\p{Script=Han}]/u.test(text)) return "cmn-CN";
  return "en-US";
}

type GoogleTtsAuth =
  | { readonly kind: "api-key"; readonly key: string; readonly project: string | undefined }
  | { readonly kind: "bearer"; readonly token: string; readonly project: string | undefined };

const GOOGLE_CHIRP_BASE_CATALOG: Omit<SpeechSynthesisCatalog, "models" | "error"> = {
  defaultModel: GOOGLE_CHIRP_TTS_MODEL_ID,
  apiKeyProvider: null,
  supportsModelSelection: true,
  supportsVoiceSelection: true,
  speedAppliedByProvider: true,
};

export const makeGoogleChirpTts = Effect.fn("GoogleChirpTts.make")(function* (
  helpers: SynthesisBackendHelpers,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const clock = yield* Clock.Clock;
  const customTransport = yield* GoogleChirpStreamingTransport;
  const http2Transport = createGoogleChirpHttp2Transport();

  let cachedToken: { readonly token: string; readonly expiresAt: number } | undefined;
  const discoveredLocales = new Map<string, string>();

  yield* Effect.addFinalizer(() => Effect.sync(http2Transport.close));

  const unavailable = (cause?: unknown) =>
    isSynthesisError(cause)
      ? cause
      : new SpeechSynthesisError({ provider: "google-chirp", reason: "unavailable", cause });

  const runGcloud = Effect.fn("GoogleChirpTts.runGcloud")(function* (args: ReadonlyArray<string>) {
    const spawnCommand = yield* resolveSpawnCommand("gcloud", args, {});
    const output = yield* spawner
      .string(
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          stdin: "ignore",
          stderr: "ignore",
          shell: spawnCommand.shell,
        }),
      )
      .pipe(
        Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.succeed("") }),
        Effect.orElseSucceed(() => ""),
      );
    const trimmed = output.trim();
    return trimmed && trimmed !== "(unset)" ? trimmed : undefined;
  });

  const cachedGcloudProject = yield* Effect.cachedWithTTL(
    runGcloud(["config", "get-value", "project"]),
    (exit) => (Exit.isSuccess(exit) && exit.value ? "10 minutes" : 0),
  );

  const resolveProject = Effect.fn("GoogleChirpTts.resolveProject")(function* () {
    const environment = yield* HostProcess.Environment;
    const fromEnv =
      environment.GOOGLE_CLOUD_PROJECT?.trim() ||
      environment.GCLOUD_PROJECT?.trim() ||
      environment.CLOUDSDK_CORE_PROJECT?.trim();
    if (fromEnv) return fromEnv;
    return yield* cachedGcloudProject;
  });

  const resolveAuth = Effect.fn("GoogleChirpTts.resolveAuth")(function* (): Effect.fn.Return<
    GoogleTtsAuth,
    SpeechSynthesisError
  > {
    const environment = yield* HostProcess.Environment;
    const envApiKey = environment.GOOGLE_CLOUD_TTS_API_KEY?.trim();
    if (envApiKey && isApiKey(envApiKey)) {
      const project =
        environment.GOOGLE_CLOUD_PROJECT?.trim() || environment.GCLOUD_PROJECT?.trim() || undefined;
      return { kind: "api-key", key: envApiKey, project };
    }
    const envToken = environment.GOOGLE_CLOUD_ACCESS_TOKEN?.trim();
    if (envToken) {
      return { kind: "bearer", token: envToken, project: yield* resolveProject() };
    }
    const now = yield* clock.currentTimeMillis;
    if (cachedToken && cachedToken.expiresAt > now) {
      return { kind: "bearer", token: cachedToken.token, project: yield* resolveProject() };
    }
    const token =
      (yield* runGcloud(["auth", "print-access-token"])) ??
      (yield* runGcloud(["auth", "application-default", "print-access-token"]));
    if (!token) {
      return yield* new SpeechSynthesisError({
        provider: "google-chirp",
        reason: "missing-key",
      });
    }
    cachedToken = { token, expiresAt: now + GCLOUD_TOKEN_TTL_MS };
    return { kind: "bearer", token, project: yield* resolveProject() };
  });

  const applyAuth = (request: HttpClientRequest.HttpClientRequest, auth: GoogleTtsAuth) => {
    const withAuth =
      auth.kind === "api-key"
        ? HttpClientRequest.setHeader(request, "x-goog-api-key", auth.key)
        : HttpClientRequest.bearerToken(request, Redacted.make(auth.token));
    return auth.project
      ? HttpClientRequest.setHeader(withAuth, "x-goog-user-project", auth.project)
      : withAuth;
  };

  const grpcAuthHeaders = (auth: GoogleTtsAuth): Record<string, string> => ({
    "content-type": "application/grpc",
    te: "trailers",
    ...(auth.kind === "api-key"
      ? { "x-goog-api-key": auth.key }
      : { authorization: `Bearer ${auth.token}` }),
    ...(auth.project ? { "x-goog-user-project": auth.project } : {}),
  });

  const fetchVoicesCatalog = Effect.fn("GoogleChirpTts.fetchVoicesCatalog")(function* () {
    const auth = yield* resolveAuth();
    const response = yield* helpers
      .execute(applyAuth(HttpClientRequest.get(GOOGLE_TTS_VOICES_URL), auth))
      .pipe(Effect.mapError(unavailable));
    if (response.status !== 200) {
      if (response.status === 401 || response.status === 403) cachedToken = undefined;
      return yield* new SpeechSynthesisError({
        provider: "google-chirp",
        reason: helpers.synthesisErrorReason(response.status),
      });
    }
    const raw = new TextDecoder().decode(
      yield* helpers.readSynthesisBody(response, "google-chirp", MAX_VOICES_CATALOG_BYTES),
    );
    const decoded = yield* decodeVoicesResponse(raw).pipe(Effect.mapError(unavailable));
    const speakers = new Map<string, string | undefined>();
    const languageSet = new Set<string>();
    for (const entry of decoded.voices ?? []) {
      const match = CHIRP3_HD_VOICE_PATTERN.exec(entry.name);
      if (!match) continue;
      const locale = match[1]!;
      const speaker = match[2]!;
      if (!speakers.has(speaker)) speakers.set(speaker, entry.ssmlGender);
      for (const code of entry.languageCodes) {
        const primary = code.split("-")[0]?.toLowerCase();
        if (primary) {
          const normalizedLang = primary === "cmn" ? "zh" : primary;
          languageSet.add(normalizedLang);
          if (!discoveredLocales.has(normalizedLang)) {
            discoveredLocales.set(normalizedLang, locale);
          }
        }
      }
    }
    const sortedSpeakers = [...speakers.keys()].toSorted((a, b) => {
      if (a === GOOGLE_CHIRP_TTS_DEFAULT_VOICE) return -1;
      if (b === GOOGLE_CHIRP_TTS_DEFAULT_VOICE) return 1;
      return a.localeCompare(b);
    });
    const voiceNames = Object.fromEntries(
      sortedSpeakers.map((speaker) => {
        const gender = speakers.get(speaker);
        const suffix = gender === "FEMALE" ? " (Female)" : gender === "MALE" ? " (Male)" : "";
        return [speaker, `${speaker}${suffix}`];
      }),
    );
    return {
      ...GOOGLE_CHIRP_BASE_CATALOG,
      hostAuthAvailable: true,
      models: [
        {
          id: GOOGLE_CHIRP_TTS_MODEL_ID,
          name: "Chirp 3 HD",
          description: "Google Cloud Chirp 3 HD natural streaming speech synthesis.",
          recommended: true,
          voices: sortedSpeakers,
          voiceNames,
          languages: [...languageSet].toSorted(),
        },
      ],
    } satisfies SpeechSynthesisCatalog;
  });

  const cachedCatalog = yield* Effect.cachedWithTTL(
    fetchVoicesCatalog().pipe(
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () =>
          Effect.fail(
            new SpeechSynthesisError({ provider: "google-chirp", reason: "unavailable" }),
          ),
      }),
    ),
    (exit) => (Exit.isSuccess(exit) ? "10 minutes" : 0),
  );

  const streamPiece = Effect.fn("GoogleChirpTts.streamPiece")(function* (
    input: SpeechSynthesisRequest,
  ) {
    const model = input.model || GOOGLE_CHIRP_TTS_MODEL_ID;
    if (model !== GOOGLE_CHIRP_TTS_MODEL_ID) {
      return yield* new SpeechSynthesisError({
        provider: "google-chirp",
        reason: "model-unavailable",
      });
    }
    const voice = resolveGoogleChirpVoice(
      input.voice,
      input.language,
      input.text,
      discoveredLocales,
    );
    const speakingRate = Math.min(2.0, Math.max(0.25, input.speed));
    const transport = customTransport ?? http2Transport.openStream;

    return Stream.unwrap(
      Effect.gen(function* () {
        const auth = yield* resolveAuth();
        const encoder = yield* Effect.promise(() =>
          streamingMp3Encoder(GOOGLE_CHIRP_SAMPLE_RATE, 1),
        );
        const frames = encodeStreamingSynthesizeRequests({
          languageCode: voice.languageCode,
          voiceName: voice.name,
          sampleRateHertz: GOOGLE_CHIRP_SAMPLE_RATE,
          speakingRate,
          text: input.text,
        });
        const headers = grpcAuthHeaders(auth);

        return Stream.callback<SpeechSynthesisPart, SpeechSynthesisError>((queue) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              let handle: GoogleChirpStreamHandle | undefined;
              let settled = false;
              let buffered: Uint8Array = new Uint8Array(0);
              let totalBytes = 0;
              let seconds = 0;

              const closeQuietly = () => {
                try {
                  handle?.close();
                } catch {}
              };

              const fail = (reason: SpeechSynthesisError["reason"], cause?: unknown) => {
                if (settled) return;
                settled = true;
                if (reason === "rejected-key" && auth.kind === "bearer") {
                  cachedToken = undefined;
                }
                Queue.failCauseUnsafe(
                  queue,
                  Cause.fail(new SpeechSynthesisError({ provider: "google-chirp", reason, cause })),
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
                handle = transport({
                  path: GOOGLE_TTS_STREAMING_GRPC_PATH,
                  headers,
                  frames,
                });
              } catch (cause) {
                fail("unavailable", cause);
                return { closeQuietly };
              }

              handle.onData((chunk) => {
                if (settled || chunk.byteLength === 0) return;
                buffered = buffered.byteLength ? concatBytes([buffered, chunk]) : chunk;
                let offset = 0;
                while (buffered.byteLength - offset >= 5) {
                  if (buffered[offset] !== 0) {
                    fail("unavailable", new Error("Unexpected compressed gRPC frame."));
                    return;
                  }
                  const frameLength = new DataView(
                    buffered.buffer,
                    buffered.byteOffset + offset + 1,
                    4,
                  ).getUint32(0, false);
                  if (frameLength > MAX_GRPC_FRAME_BYTES) {
                    fail("unavailable", new Error("gRPC response frame exceeded size limit."));
                    return;
                  }
                  if (buffered.byteLength - offset < 5 + frameLength) break;
                  const message = buffered.subarray(offset + 5, offset + 5 + frameLength);
                  offset += 5 + frameLength;

                  const pcmBytes = decodeStreamingSynthesizeResponseAudio(message);
                  if (!pcmBytes || pcmBytes.byteLength === 0) continue;
                  totalBytes += pcmBytes.byteLength;
                  if (totalBytes > MAX_SYNTHESIS_BYTES) {
                    fail("unavailable");
                    return;
                  }
                  const { pcm, mp3 } = encoder.push(pcmBytes);
                  if (pcm.length) {
                    Queue.offerUnsafe(queue, {
                      pcm,
                      rate: GOOGLE_CHIRP_SAMPLE_RATE,
                      startSeconds: seconds,
                      span: { start: 0, end: input.text.length },
                    });
                    seconds += pcm.length / GOOGLE_CHIRP_SAMPLE_RATE;
                  }
                  if (mp3.length) Queue.offerUnsafe(queue, mp3);
                }
                if (offset > 0) {
                  buffered =
                    offset === buffered.byteLength ? new Uint8Array(0) : buffered.slice(offset);
                }
              });

              handle.onEnd((status) => {
                if (settled) return;
                const badHttp =
                  status.httpStatus !== undefined &&
                  (status.httpStatus < 200 || status.httpStatus >= 300);
                if (badHttp || status.grpcStatus?.trim() !== "0") {
                  fail(mapGrpcErrorReason(status), status.grpcMessage ?? status.grpcStatus);
                  return;
                }
                if (buffered.byteLength > 0 || totalBytes === 0) {
                  fail("unavailable", new Error("Incomplete gRPC audio response."));
                  return;
                }
                finish();
              });

              handle.onError((error) => {
                fail("unavailable", error);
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
    catalog: GOOGLE_CHIRP_BASE_CATALOG,
    resolveCatalog: cachedCatalog,
    streamPiece,
  };
  return backend;
});
