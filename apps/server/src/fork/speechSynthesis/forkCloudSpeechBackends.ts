import { ServerSettingsError } from "@t3tools/contracts/settings";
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
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { SpeechSynthesisPart } from "../../speech/CloudSpeech.ts";
import { MAX_SYNTHESIS_BYTES } from "../../speech/synthesisAudio.ts";
import { makeGoogleChirpTts } from "./googleChirpTts.ts";
import { makeOpenAiRealtimeTts } from "./openAiRealtimeTts.ts";

const SYNTHESIS_STALL_TIMEOUT = "30 seconds";
const isSynthesisError = Schema.is(SpeechSynthesisError);
const isServerSettingsError = Schema.is(ServerSettingsError);

export interface SynthesisBackend {
  readonly catalog: Omit<SpeechSynthesisCatalog, "models" | "error">;
  readonly resolveCatalog: Effect.Effect<
    SpeechSynthesisCatalog,
    SpeechSynthesisError | ServerSettingsError
  >;
  readonly streamPiece: (
    input: SpeechSynthesisRequest,
  ) => Effect.Effect<
    Stream.Stream<SpeechSynthesisPart, SpeechSynthesisError | ServerSettingsError>,
    SpeechSynthesisError | ServerSettingsError
  >;
}

export interface SynthesisBackendHelpers {
  readonly execute: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>;
  readonly readSynthesisBody: (
    response: HttpClientResponse.HttpClientResponse,
    provider: SpeechSynthesisProvider,
    limit: number,
  ) => Effect.Effect<Uint8Array, SpeechSynthesisError>;
  readonly synthesisErrorReason: (status: number) => SpeechSynthesisError["reason"];
  readonly resolveOptionalKey: (
    provider: CloudSpeechProvider,
    errorProvider: CloudSpeechSynthesisProvider,
  ) => Effect.Effect<string | null, SpeechSynthesisError | ServerSettingsError>;
}

export interface UpstreamCloudSpeechHooks {
  readonly execute: SynthesisBackendHelpers["execute"];
  readonly readSynthesisBody: SynthesisBackendHelpers["readSynthesisBody"];
  readonly synthesisErrorReason: SynthesisBackendHelpers["synthesisErrorReason"];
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

function wrapForkBackend(
  provider: ForkCloudSpeechSynthesisProvider,
  backend: SynthesisBackend,
): SynthesisBackend {
  const unavailable = (cause?: unknown) =>
    isSynthesisError(cause)
      ? cause
      : new SpeechSynthesisError({ provider, reason: "unavailable", cause });
  return {
    catalog: backend.catalog,
    resolveCatalog: backend.resolveCatalog.pipe(
      Effect.catchTags({
        SpeechSynthesisError: (error) =>
          Effect.succeed({ ...backend.catalog, models: [], error: error.message }),
      }),
    ),
    streamPiece: (input) =>
      backend.streamPiece(input).pipe(
        Effect.map((parts) => {
          let size = 0;
          return parts.pipe(
            Stream.mapError((cause) => (isServerSettingsError(cause) ? cause : unavailable(cause))),
            Stream.mapEffect((part) =>
              part instanceof Uint8Array && (size += part.byteLength) > MAX_SYNTHESIS_BYTES
                ? Effect.fail(unavailable())
                : Effect.succeed(part),
            ),
            Stream.timeoutOrElse({
              duration: SYNTHESIS_STALL_TIMEOUT,
              orElse: () => Stream.fail(unavailable()),
            }),
          );
        }),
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
    execute: hooks.execute,
    readSynthesisBody: hooks.readSynthesisBody,
    synthesisErrorReason: hooks.synthesisErrorReason,
    resolveOptionalKey,
  };

  const openAiRealtime = wrapForkBackend("openai-realtime", yield* makeOpenAiRealtimeTts(helpers));
  const googleChirp = wrapForkBackend("google-chirp", yield* makeGoogleChirpTts(helpers));
  const backends: Record<ForkCloudSpeechSynthesisProvider, SynthesisBackend> = {
    "openai-realtime": openAiRealtime,
    "google-chirp": googleChirp,
  };
  return backends;
});
