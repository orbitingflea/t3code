import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  SERVER_MODEL_DICTATION_MAX_AUDIO_BYTES,
  type VoiceMessageTranscriptApplyOutcome,
} from "@t3tools/contracts/fork/voiceTranscription";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import {
  isSilentVoiceSamples,
  NO_VOICE_DETECTED_TRANSCRIPT,
  NO_VOICE_TRANSCRIPTION_PROVIDER,
  resolveVoiceTranscriptionTarget,
} from "@t3tools/shared/fork/voiceTranscription";
import { makeVoiceDecoder } from "@t3tools/shared/m4a";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import { isAntigravitySignInRequiredError } from "../../provider/antigravityAuthSupport.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { findLaunchHookNoAvailableAccountError } from "../launchHook/launchHook.ts";
import { readPcm16Wav } from "../pcm16Wav.ts";
import { placeByShare, readTimedTranscript, selectionFallsInside } from "./timedTranscript.ts";
import { makeVoiceCompressor, toVoiceUpload } from "../voiceCompression/voiceCompression.ts";

const MAX_ERROR_MESSAGE_CHARS = 300;
const MAX_SILENCE_CHECK_PCM_BYTES = 64 * 1024 * 1024;
export const VOICE_TRANSCRIPTION_MAX_RETRIES = 2;
export const VOICE_TRANSCRIPTION_RETRY_DELAY = Duration.seconds(5);

/** Waiting longer than this for a free account would hold up the thread's later recordings. */
const MAX_ACCOUNT_WAIT = Duration.minutes(1);

/** Marks a provider failure that the same recording and prompt would only repeat. */
export class NonRetryableVoiceTranscriptionError extends Schema.TaggedError<NonRetryableVoiceTranscriptionError>()(
  "NonRetryableVoiceTranscriptionError",
  {},
) {}

const isPermanentCause = Schema.is(
  Schema.Union([ProviderSetupError, NonRetryableVoiceTranscriptionError]),
);

class VoiceTranscriptionStepError extends Schema.TaggedError<VoiceTranscriptionStepError>()(
  "VoiceTranscriptionStepError",
  {
    detail: Schema.String,
    /** Absent when another attempt cannot help. */
    retryAfter: Schema.optional(Schema.Duration),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isStepError = Schema.is(VoiceTranscriptionStepError);

function toStepError(
  cause: Cause.Cause<ProviderDriverError | VoiceTranscriptionStepError>,
): VoiceTranscriptionStepError {
  const error = Option.getOrUndefined(Cause.findErrorOption(cause));
  if (isStepError(error)) return error;
  if (error === undefined) {
    // Signing out or reconfiguring the account interrupts its running processes.
    return new VoiceTranscriptionStepError({
      detail: Cause.hasInterruptsOnly(cause)
        ? "Voice transcription was interrupted."
        : "Voice transcription failed.",
      retryAfter: VOICE_TRANSCRIPTION_RETRY_DELAY,
      cause,
    });
  }
  const noAccount = findLaunchHookNoAvailableAccountError(error);
  if (noAccount !== undefined) {
    const wait = Duration.seconds(noAccount.retryAfterSeconds);
    return new VoiceTranscriptionStepError({
      detail: noAccount.detail,
      ...(Duration.isLessThanOrEqualTo(wait, MAX_ACCOUNT_WAIT)
        ? { retryAfter: Duration.max(wait, VOICE_TRANSCRIPTION_RETRY_DELAY) }
        : {}),
      cause: error,
    });
  }
  return new VoiceTranscriptionStepError({
    detail: error.detail,
    ...(isPermanentCause(error.cause) || isAntigravitySignInRequiredError(error.cause)
      ? {}
      : { retryAfter: VOICE_TRANSCRIPTION_RETRY_DELAY }),
    cause: error,
  });
}

function summarizeVoiceTranscriptionError(detail: string): string {
  const trimmed = detail.replace(/\s+/g, " ").trim();
  if (trimmed.length === 0) return "Voice transcription failed.";
  return trimmed.length <= MAX_ERROR_MESSAGE_CHARS
    ? trimmed
    : `${trimmed.slice(0, MAX_ERROR_MESSAGE_CHARS - 1).trimEnd()}…`;
}

interface VoiceTranscriptionRequest {
  readonly prompt: string;
  /** What the user selected while speaking, so the transcript also tells where each one falls. */
  readonly selections?:
    | { readonly timesMs: ReadonlyArray<number>; readonly timedPrompt: string }
    | undefined;
  readonly projectId: ProjectId | null;
  readonly logContext: Readonly<Record<string, unknown>>;
  /** Read before another model call, so a recording nobody waits for stops using the model. */
  readonly isWanted?: Effect.Effect<boolean> | undefined;
}

export interface VoiceTranscriber {
  readonly transcribeAudio: (
    input: VoiceTranscriptionRequest & {
      readonly audioBytes: Uint8Array;
      readonly mimeType: string;
    },
  ) => Effect.Effect<VoiceMessageTranscriptApplyOutcome>;
  readonly transcribeAttachment: (
    input: VoiceTranscriptionRequest & { readonly attachment: ChatAttachment | undefined },
  ) => Effect.Effect<VoiceMessageTranscriptApplyOutcome>;
}

export const makeVoiceTranscriber = Effect.gen(function* () {
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const decodeVoice = yield* makeVoiceDecoder;
  const { compress } = yield* makeVoiceCompressor;

  const failed = (logContext: Readonly<Record<string, unknown>>, detail: string, cause?: unknown) =>
    Effect.logWarning("Voice transcription failed", {
      ...logContext,
      detail,
      ...(cause === undefined ? {} : { cause }),
    }).pipe(
      Effect.as({ status: "failed" as const, error: summarizeVoiceTranscriptionError(detail) }),
    );

  const resolveTranscriber = Effect.fn("voiceTranscription.resolveTranscriber")(function* (
    projectId: ProjectId | null,
  ) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new VoiceTranscriptionStepError({
            detail: "Could not read the voice transcription settings.",
            cause,
          }),
      ),
    );
    const target = resolveVoiceTranscriptionTarget(
      settings,
      yield* providerRegistry.getProviders,
      projectId,
    );
    if (!target.available) {
      return yield* new VoiceTranscriptionStepError({ detail: target.reason });
    }
    const instance = yield* instances.getInstance(target.instanceId);
    if (!instance?.enabled || instance.transcribeVoice === undefined) {
      return yield* new VoiceTranscriptionStepError({ detail: NO_VOICE_TRANSCRIPTION_PROVIDER });
    }
    return {
      transcribeVoice: instance.transcribeVoice,
      model: target.model.slug,
      thoughtLevel: target.thoughtLevel,
    };
  });

  const transcribeAudio: VoiceTranscriber["transcribeAudio"] = Effect.fn(
    "voiceTranscription.transcribeAudio",
  )(function* ({ audioBytes, mimeType, prompt, selections, projectId, logContext, isWanted }) {
    const wav = readPcm16Wav(audioBytes);
    const s16le = wav.ok
      ? Option.some(wav.s16le)
      : yield* decodeVoice(audioBytes, MAX_SILENCE_CHECK_PCM_BYTES);
    const samplesPerSecond = wav.ok ? wav.sampleRate * wav.channels : 16_000;
    const placed =
      selections !== undefined && Option.isSome(s16le)
        ? { ...selections, durationMs: (s16le.value.byteLength / 2 / samplesPerSecond) * 1000 }
        : undefined;
    const completed = (transcript: string) => ({
      status: "completed" as const,
      ...(placed === undefined
        ? { transcript }
        : placeByShare(transcript, placed.timesMs, placed.durationMs)),
    });
    if (Option.isSome(s16le) && isSilentVoiceSamples({ s16le: s16le.value })) {
      return completed(NO_VOICE_DETECTED_TRANSCRIPT);
    }
    const upload = wav.ok
      ? toVoiceUpload(audioBytes, yield* compress(audioBytes))
      : { audioBytes, mimeType };
    const transcribe = (requestPrompt: string) =>
      resolveTranscriber(projectId).pipe(
        Effect.flatMap(({ transcribeVoice, model, thoughtLevel }) =>
          transcribeVoice({ ...upload, prompt: requestPrompt, model, thoughtLevel }),
        ),
        Effect.catchCause((cause) => Effect.fail(toStepError(cause))),
      );
    let timed =
      placed !== undefined && selectionFallsInside(placed.timesMs, placed.durationMs)
        ? placed
        : undefined;
    for (let attempt = 1; ; attempt += 1) {
      let result = yield* Effect.result(transcribe(timed?.timedPrompt ?? prompt));
      if (Result.isSuccess(result) && timed !== undefined) {
        const read = readTimedTranscript(result.success, timed.timesMs, timed.durationMs);
        if (Option.isSome(read)) return { status: "completed" as const, ...read.value };
        yield* Effect.logWarning("Voice transcript came back without phrase times", logContext);
        timed = undefined;
        if (isWanted !== undefined && !(yield* isWanted)) {
          return yield* failed(logContext, "Voice transcription was cancelled.");
        }
        result = yield* Effect.result(transcribe(prompt));
      }
      if (Result.isSuccess(result)) return completed(result.success);
      const { detail, retryAfter, cause } = result.failure;
      if (retryAfter === undefined || attempt > VOICE_TRANSCRIPTION_MAX_RETRIES) {
        return yield* failed(logContext, detail, cause);
      }
      yield* Effect.logWarning("Voice transcription attempt failed; retrying", {
        ...logContext,
        attempt,
        maxAttempts: VOICE_TRANSCRIPTION_MAX_RETRIES + 1,
        detail,
        ...(cause === undefined ? {} : { cause }),
      });
      yield* Effect.sleep(retryAfter);
      if (isWanted !== undefined && !(yield* isWanted)) {
        return yield* failed(logContext, detail, cause);
      }
    }
  });

  const transcribeAttachment: VoiceTranscriber["transcribeAttachment"] = Effect.fn(
    "voiceTranscription.transcribeAttachment",
  )(function* ({ attachment, ...input }) {
    if (attachment === undefined) {
      return yield* failed(input.logContext, "Voice recording attachment is missing.");
    }
    const filePath = resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment });
    if (filePath === null) {
      return yield* failed(input.logContext, "Voice recording path could not be resolved.");
    }
    const size = yield* fileSystem.stat(filePath).pipe(
      Effect.map((info) => info.size),
      Effect.option,
    );
    if (Option.isSome(size) && size.value > SERVER_MODEL_DICTATION_MAX_AUDIO_BYTES) {
      return yield* failed(input.logContext, "Voice recording is too large to transcribe.");
    }
    const audioBytes = yield* fileSystem.readFile(filePath).pipe(Effect.option);
    if (Option.isNone(audioBytes)) {
      return yield* failed(input.logContext, "Could not read voice recording file.");
    }
    return yield* transcribeAudio({
      ...input,
      audioBytes: audioBytes.value,
      mimeType: attachment.mimeType,
    });
  });

  return { transcribeAudio, transcribeAttachment } satisfies VoiceTranscriber;
});
