import {
  GOOGLE_CHIRP_TTS_DEFAULT_VOICE,
  GOOGLE_CHIRP_TTS_MODEL_ID,
} from "@t3tools/contracts/fork/cloudSpeechSynthesis";
import { SpeechSynthesisError, type SpeechSynthesisRequest } from "@t3tools/contracts/readAloud";
import { CloudSpeechApiKey } from "@t3tools/contracts/speech";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type { Dispatcher } from "undici";
import type { PcmSynthesisBackend, SynthesisBackendHelpers } from "./forkCloudSpeechBackends.ts";
import { makeGrpcDispatcher, streamChirpAudio } from "./googleChirpGrpc.ts";

const GOOGLE_TTS_VOICES_URL = "https://texttospeech.googleapis.com/v1/voices";
const MAX_VOICES_CATALOG_BYTES = 2 * 1024 * 1024;
const CHIRP3_HD_VOICE_PATTERN = /^([a-z]{2,3}-[A-Za-z0-9-]+)-Chirp3-HD-([A-Za-z0-9_-]+)$/;
const isApiKey = Schema.is(CloudSpeechApiKey);
const isSynthesisError = Schema.is(SpeechSynthesisError);

/** Tests replace the network below the gRPC protocol. */
export const GoogleChirpDispatcher = Context.Reference<() => Dispatcher>(
  "t3/fork/speechSynthesis/GoogleChirpDispatcher",
  { defaultValue: () => makeGrpcDispatcher },
);

/** Languages with a Chirp 3 HD voice: https://cloud.google.com/text-to-speech/docs/chirp3-hd */
const CHIRP_LANGUAGES = new Set(
  (
    "ar bg bn cs da de el en es et fi fr gu he hi hr hu id it ja kn ko lt lv ml mr nb nl no pa " +
    "pl pt ro ru sk sl sr sv sw ta te th tr uk ur vi yue zh"
  ).split(" "),
);

/** Languages whose Chirp 3 HD locale is not their most likely region. */
const CHIRP_LOCALES: Readonly<Record<string, string>> = {
  ar: "ar-XA",
  bn: "bn-IN",
  no: "nb-NO",
  sw: "sw-KE",
  ur: "ur-IN",
  zh: "cmn-CN",
};

/** Scripts that name a language on their own, where other languages also use the Latin one. */
const SCRIPT_LANGUAGES = [
  [/\p{Script=Arabic}/gu, "ar"],
  [/\p{Script=Bengali}/gu, "bn"],
  [/\p{Script=Cyrillic}/gu, "ru"],
  [/\p{Script=Devanagari}/gu, "hi"],
  [/\p{Script=Greek}/gu, "el"],
  [/\p{Script=Gujarati}/gu, "gu"],
  [/\p{Script=Gurmukhi}/gu, "pa"],
  [/\p{Script=Hebrew}/gu, "he"],
  [/\p{Script=Kannada}/gu, "kn"],
  [/\p{Script=Malayalam}/gu, "ml"],
  [/\p{Script=Tamil}/gu, "ta"],
  [/\p{Script=Telugu}/gu, "te"],
  [/\p{Script=Thai}/gu, "th"],
] as const;

function detectLanguage(text: string): string {
  // One kana, Hangul or Han character decides: those voices also read the English around it.
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return "ja";
  if (/\p{Script=Hangul}/u.test(text)) return "ko";
  if (/\p{Script=Han}/u.test(text)) return "zh";
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  const main = SCRIPT_LANGUAGES.find(([script]) => (text.match(script)?.length ?? 0) * 2 > letters);
  return main?.[1] ?? "en";
}

function chirpLocale(language: string): string | undefined {
  try {
    const locale = new Intl.Locale(language);
    // Google has no Chirp 3 HD voice for Taiwan, so every Chinese tag uses the mainland one.
    if (locale.language === "zh") return CHIRP_LOCALES.zh;
    if (locale.region) return `${locale.language}-${locale.region}`;
    if (!CHIRP_LANGUAGES.has(locale.language)) return undefined;
    return CHIRP_LOCALES[locale.language] ?? `${locale.language}-${locale.maximize().region}`;
  } catch {
    return undefined;
  }
}

export function resolveGoogleChirpVoice(
  voice: string,
  language: string,
  text: string,
): { readonly languageCode: string; readonly name: string } {
  const name = voice.trim();
  const fullName = CHIRP3_HD_VOICE_PATTERN.exec(name);
  if (fullName) return { languageCode: fullName[1]!, name };
  const languageCode =
    (language === "auto" ? undefined : chirpLocale(language)) ??
    chirpLocale(detectLanguage(text)) ??
    "en-US";
  return {
    languageCode,
    name: `${languageCode}-Chirp3-HD-${name || GOOGLE_CHIRP_TTS_DEFAULT_VOICE}`,
  };
}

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

const chirpError = (reason: SpeechSynthesisError["reason"], cause?: unknown) =>
  new SpeechSynthesisError({ provider: "google-chirp", reason, cause });
const unavailable = (cause: unknown) =>
  isSynthesisError(cause) ? cause : chirpError("unavailable", cause);

export const makeGoogleChirpTts = Effect.fn("GoogleChirpTts.make")(function* (
  helpers: SynthesisBackendHelpers,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const makeDispatcher = yield* GoogleChirpDispatcher;
  const scope = yield* Effect.scope;
  const dispatcher = yield* Effect.cached(
    Effect.acquireRelease(Effect.sync(makeDispatcher), (open) =>
      Effect.promise(() => open.destroy()),
    ).pipe(Scope.provide(scope)),
  );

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

  const authHeaders = (
    credential: Readonly<Record<string, string>>,
    project: string | undefined,
  ): Readonly<Record<string, string>> =>
    project ? { ...credential, "x-goog-user-project": project } : credential;

  const configuredProject = Effect.map(
    HostProcess.Environment,
    (environment) => environment.GOOGLE_CLOUD_PROJECT?.trim() || environment.GCLOUD_PROJECT?.trim(),
  );
  const resolveProject = Effect.fn("GoogleChirpTts.resolveProject")(function* () {
    return (
      (yield* configuredProject) ||
      (yield* HostProcess.Environment).CLOUDSDK_CORE_PROJECT?.trim() ||
      (yield* runGcloud(["config", "get-value", "project"]))
    );
  });

  // Cached as one value: a token must never be paired with another account's project.
  const [gcloudAuth, forgetGcloudAuth] = yield* Effect.cachedInvalidateWithTTL(
    Effect.gen(function* () {
      const token =
        (yield* runGcloud(["auth", "print-access-token"])) ??
        (yield* runGcloud(["auth", "application-default", "print-access-token"]));
      if (!token) return yield* chirpError("missing-key");
      return authHeaders({ authorization: `Bearer ${token}` }, yield* resolveProject());
    }),
    (exit) => (Exit.isSuccess(exit) ? "45 minutes" : 0),
  );

  const resolveAuth = Effect.fn("GoogleChirpTts.resolveAuth")(function* () {
    if (!helpers.hostCredentialsAllowed("google")) return yield* chirpError("policy-blocked");
    const environment = yield* HostProcess.Environment;
    const apiKey = environment.GOOGLE_CLOUD_TTS_API_KEY?.trim();
    if (isApiKey(apiKey))
      return authHeaders({ "x-goog-api-key": apiKey }, yield* configuredProject);
    const token = environment.GOOGLE_CLOUD_ACCESS_TOKEN?.trim();
    if (token) return authHeaders({ authorization: `Bearer ${token}` }, yield* resolveProject());
    return yield* gcloudAuth;
  });

  const forgetRejectedAuth = (error: SpeechSynthesisError) =>
    error.reason === "rejected-key" ? forgetGcloudAuth : Effect.void;

  const fetchModels = Effect.fn("GoogleChirpTts.fetchModels")(function* () {
    const response = yield* helpers
      .execute(
        HttpClientRequest.get(GOOGLE_TTS_VOICES_URL).pipe(
          HttpClientRequest.setHeaders(yield* resolveAuth()),
        ),
      )
      .pipe(Effect.mapError(unavailable));
    if (response.status !== 200)
      return yield* chirpError(helpers.synthesisErrorReason(response.status));
    const raw = new TextDecoder().decode(
      yield* helpers.readSynthesisBody(response, "google-chirp", MAX_VOICES_CATALOG_BYTES),
    );
    const decoded = yield* decodeVoicesResponse(raw).pipe(Effect.mapError(unavailable));
    const speakers = new Map<string, string | undefined>();
    const languageSet = new Set<string>();
    for (const entry of decoded.voices ?? []) {
      const match = CHIRP3_HD_VOICE_PATTERN.exec(entry.name);
      if (!match) continue;
      const speaker = match[2]!;
      if (!speakers.has(speaker)) speakers.set(speaker, entry.ssmlGender);
      for (const code of entry.languageCodes) {
        const primary = code.split("-")[0]?.toLowerCase();
        if (primary) languageSet.add(primary === "cmn" ? "zh" : primary);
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
    };
  });

  const models = yield* Effect.cachedWithTTL(
    fetchModels().pipe(
      Effect.tapError(forgetRejectedAuth),
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () => Effect.fail(chirpError("unavailable")),
      }),
    ),
    (exit) => (Exit.isSuccess(exit) ? "10 minutes" : 0),
  );

  const speak = Effect.fn("GoogleChirpTts.speak")(function* (input: SpeechSynthesisRequest) {
    if (input.model && input.model !== GOOGLE_CHIRP_TTS_MODEL_ID)
      return yield* chirpError("model-unavailable");
    const voice = resolveGoogleChirpVoice(input.voice, input.language, input.text);
    const audio = streamChirpAudio(
      yield* dispatcher,
      yield* resolveAuth(),
      {
        languageCode: voice.languageCode,
        voiceName: voice.name,
        sampleRateHertz: helpers.sampleRate,
        speakingRate: Math.min(2, Math.max(0.25, input.speed)),
        text: input.text,
      },
      yield* Effect.abortSignal,
    );
    return Stream.fromAsyncIterable(audio, unavailable).pipe(Stream.tapError(forgetRejectedAuth));
  });

  return {
    catalog: {
      defaultModel: GOOGLE_CHIRP_TTS_MODEL_ID,
      apiKeyProvider: null,
      hostAuthAvailable: false,
      supportsModelSelection: true,
      supportsVoiceSelection: true,
      speedAppliedByProvider: true,
    },
    models,
    speak: (input) => Stream.unwrap(speak(input)),
  } satisfies PcmSynthesisBackend;
});
