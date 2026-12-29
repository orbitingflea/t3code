import { isManagedSettingPath, type ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import {
  type CloudSpeechSynthesisProvider,
  type SpeechSynthesisCatalog,
  SpeechSynthesisError,
  type SpeechSynthesisProvider,
  type SpeechSynthesisRequest,
} from "@t3tools/contracts/readAloud";
import type { CloudSpeechProvider } from "@t3tools/contracts/speech";
import type { ForkCloudSpeechSynthesisProvider } from "@t3tools/contracts/fork/cloudSpeechSynthesis";
import type { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import * as Effect from "effect/Effect";
import type * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Stream from "effect/Stream";
import type { SpeechSynthesisPart } from "../../speech/CloudSpeech.ts";
import { MAX_SYNTHESIS_BYTES, streamingMp3Encoder } from "../../speech/synthesisAudio.ts";
import { makeGoogleChirpTts } from "./googleChirpTts.ts";
import { makeOpenAiRealtimeTts } from "./openAiRealtimeTts.ts";

const SAMPLE_RATE = 24_000;
const SYNTHESIS_STALL_TIMEOUT = "30 seconds";

export interface PcmSynthesisBackend {
  readonly catalog: Omit<SpeechSynthesisCatalog, "models" | "error">;
  readonly models: Effect.Effect<
    Pick<SpeechSynthesisCatalog, "models" | "hostAuthAvailable">,
    SpeechSynthesisError | ServerSettingsError
  >;
  /** Mono little-endian 16-bit PCM at the helpers' `sampleRate`, in chunks of any size. */
  readonly speak: (
    input: SpeechSynthesisRequest,
  ) => Stream.Stream<Uint8Array, SpeechSynthesisError | ServerSettingsError>;
}

export interface UpstreamCloudSpeechHooks {
  readonly execute: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>;
  readonly readSynthesisBody: (
    response: HttpClientResponse.HttpClientResponse,
    provider: SpeechSynthesisProvider,
    limit: number,
  ) => Effect.Effect<Uint8Array, SpeechSynthesisError>;
  readonly synthesisErrorReason: (status: number) => SpeechSynthesisError["reason"];
  readonly managedPolicy: ManagedPolicySummary | undefined;
  readonly credentials: Effect.Effect<
    Partial<Record<CloudSpeechProvider, SettingsSecretValue>>,
    ServerSettingsError
  >;
  readonly resolveKey: <E>(
    source: SettingsSecretValue | undefined,
    failure: (reason: "missing-key" | "unreadable-key", cause?: unknown) => E,
  ) => Effect.Effect<string, E>;
  readonly sameCredential: (left: SettingsSecretValue, right: SettingsSecretValue) => boolean;
}

export interface SynthesisBackendHelpers extends Pick<
  UpstreamCloudSpeechHooks,
  "execute" | "readSynthesisBody" | "synthesisErrorReason"
> {
  readonly sampleRate: number;
  /**
   * False when the managed policy fixes this credential, so the host's own stays unused. Google has
   * no key in Settings, so only a lock on all speech credentials reaches it.
   */
  readonly hostCredentialsAllowed: (credential: "google" | "openai") => boolean;
  readonly hasConfiguredKey: (
    provider: CloudSpeechProvider,
  ) => Effect.Effect<boolean, ServerSettingsError>;
  readonly resolveOptionalKey: (
    provider: CloudSpeechProvider,
    errorProvider: CloudSpeechSynthesisProvider,
  ) => Effect.Effect<string | null, SpeechSynthesisError | ServerSettingsError>;
}

function wrapBackend(provider: ForkCloudSpeechSynthesisProvider, backend: PcmSynthesisBackend) {
  const unavailable = () => new SpeechSynthesisError({ provider, reason: "unavailable" });
  return {
    resolveCatalog: backend.models.pipe(
      Effect.map((models): SpeechSynthesisCatalog => ({ ...backend.catalog, ...models })),
      Effect.catchTags({
        SpeechSynthesisError: (error) =>
          Effect.succeed({
            ...backend.catalog,
            models: [],
            error: error.message,
            errorReason: error.reason,
          }),
      }),
    ),
    stream: (input: SpeechSynthesisRequest) =>
      Stream.unwrap(
        Effect.promise(() => streamingMp3Encoder(SAMPLE_RATE, 1)).pipe(
          Effect.map((encoder) => {
            let size = 0;
            let samples = 0;
            return backend.speak(input).pipe(
              Stream.timeoutOrElse({
                duration: SYNTHESIS_STALL_TIMEOUT,
                orElse: () => Stream.fail(unavailable()),
              }),
              Stream.flatMap((chunk) => {
                size += chunk.byteLength;
                if (size > MAX_SYNTHESIS_BYTES) return Stream.fail(unavailable());
                const { pcm, mp3 } = encoder.push(chunk);
                const parts: SpeechSynthesisPart[] = [];
                if (pcm.length) {
                  parts.push({
                    pcm,
                    rate: SAMPLE_RATE,
                    startSeconds: samples / SAMPLE_RATE,
                    span: { start: 0, end: input.text.length },
                  });
                  samples += pcm.length;
                }
                if (mp3.length) parts.push(mp3);
                return Stream.fromIterable(parts);
              }),
              Stream.concat(
                Stream.suspend(() => {
                  if (samples === 0) return Stream.fail(unavailable());
                  const tail = encoder.flush();
                  return Stream.fromIterable<SpeechSynthesisPart>(tail.length ? [tail] : []);
                }),
              ),
            );
          }),
        ),
      ),
  };
}

export const makeForkCloudSpeechBackends = Effect.fn("ForkCloudSpeechBackends.make")(function* (
  hooks: UpstreamCloudSpeechHooks,
) {
  const resolveOptionalKey = Effect.fn("ForkCloudSpeechBackends.resolveOptionalKey")(function* (
    provider: CloudSpeechProvider,
    errorProvider: CloudSpeechSynthesisProvider,
  ) {
    const source = (yield* hooks.credentials)[provider];
    if (!source) return null;
    const key = yield* hooks.resolveKey(
      source,
      (reason, cause) => new SpeechSynthesisError({ provider: errorProvider, reason, cause }),
    );
    const current = (yield* hooks.credentials)[provider];
    if (!current || !hooks.sameCredential(source, current))
      return yield* new SpeechSynthesisError({ provider: errorProvider, reason: "key-changed" });
    return key;
  });

  const helpers: SynthesisBackendHelpers = {
    ...hooks,
    sampleRate: SAMPLE_RATE,
    hostCredentialsAllowed: (credential) =>
      !isManagedSettingPath(hooks.managedPolicy, `cloudSpeechCredentials.${credential}`),
    hasConfiguredKey: (provider) =>
      Effect.map(hooks.credentials, (credentials) => Boolean(credentials[provider])),
    resolveOptionalKey,
  };
  return {
    "openai-realtime": wrapBackend("openai-realtime", yield* makeOpenAiRealtimeTts(helpers)),
    "google-chirp": wrapBackend("google-chirp", yield* makeGoogleChirpTts(helpers)),
  } satisfies Record<ForkCloudSpeechSynthesisProvider, unknown>;
});
