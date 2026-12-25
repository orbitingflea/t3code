import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { VoiceMessageTranscriptApplyOutcome } from "@t3tools/contracts/fork/voiceTranscription";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import {
  isSilentVoiceSamples,
  NO_VOICE_DETECTED_TRANSCRIPT,
  NO_VOICE_TRANSCRIPTION_PROVIDER,
  resolveVoiceTranscriptionTarget,
} from "@t3tools/shared/fork/voiceTranscription";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import type { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import { isAntigravitySignInRequiredError } from "../../provider/antigravityAuthSupport.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { readPcm16Wav } from "../pcm16Wav.ts";

const MAX_ERROR_MESSAGE_CHARS = 300;
export const VOICE_TRANSCRIPTION_MAX_RETRIES = 2;
export const VOICE_TRANSCRIPTION_RETRY_DELAY = Duration.seconds(5);

const isProviderSetupError = Schema.is(ProviderSetupError);

export class NonRetryableVoiceTranscriptionError extends Schema.TaggedError<NonRetryableVoiceTranscriptionError>()(
  "NonRetryableVoiceTranscriptionError",
  {
    reason: Schema.Literals(["output-limit", "disallowed-interaction"]),
  },
) {}

const isNonRetryableVoiceTranscriptionError = Schema.is(NonRetryableVoiceTranscriptionError);

function isRetryableVoiceTranscriptionError(error: ProviderDriverError): boolean {
  return (
    !isProviderSetupError(error.cause) &&
    !isAntigravitySignInRequiredError(error.cause) &&
    !isNonRetryableVoiceTranscriptionError(error.cause)
  );
}

class VoiceTranscriptionStepError extends Schema.TaggedError<VoiceTranscriptionStepError>()(
  "VoiceTranscriptionStepError",
  {
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

function summarizeVoiceTranscriptionError(detail: string): string {
  const trimmed = detail.replace(/\s+/g, " ").trim();
  if (trimmed.length === 0) return "Voice transcription failed.";
  return trimmed.length <= MAX_ERROR_MESSAGE_CHARS
    ? trimmed
    : `${trimmed.slice(0, MAX_ERROR_MESSAGE_CHARS - 1).trimEnd()}…`;
}

export interface VoiceTranscriber {
  readonly transcribeAudio: (input: {
    readonly audioBytes: Uint8Array;
    readonly mimeType: string;
    readonly prompt: string;
    readonly projectId: ProjectId | null;
    readonly logContext: Readonly<Record<string, unknown>>;
  }) => Effect.Effect<VoiceMessageTranscriptApplyOutcome>;
  readonly transcribeAttachment: (input: {
    readonly attachment: ChatAttachment | undefined;
    readonly prompt: string;
    readonly projectId: ProjectId | null;
    readonly logContext: Readonly<Record<string, unknown>>;
  }) => Effect.Effect<VoiceMessageTranscriptApplyOutcome>;
}

export const makeVoiceTranscriber = Effect.gen(function* () {
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;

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
  )(function* ({ audioBytes, mimeType, prompt, projectId, logContext }) {
    const wav = readPcm16Wav(audioBytes);
    if (wav.ok && isSilentVoiceSamples(wav)) {
      return { status: "completed" as const, transcript: NO_VOICE_DETECTED_TRANSCRIPT };
    }
    return yield* Effect.gen(function* () {
      const { transcribeVoice, model, thoughtLevel } = yield* resolveTranscriber(projectId);
      let attempt = 0;
      const transcript = yield* Effect.suspend(() => {
        attempt += 1;
        return transcribeVoice({ audioBytes, mimeType, prompt, model, thoughtLevel });
      }).pipe(
        Effect.tapError((cause) =>
          attempt <= VOICE_TRANSCRIPTION_MAX_RETRIES && isRetryableVoiceTranscriptionError(cause)
            ? Effect.logWarning("Voice transcription attempt failed; retrying", {
                ...logContext,
                attempt,
                maxAttempts: VOICE_TRANSCRIPTION_MAX_RETRIES + 1,
                detail: cause.detail,
                ...(cause.cause === undefined ? {} : { cause: cause.cause }),
              })
            : Effect.void,
        ),
        Effect.retry({
          times: VOICE_TRANSCRIPTION_MAX_RETRIES,
          while: isRetryableVoiceTranscriptionError,
          schedule: Schedule.spaced(VOICE_TRANSCRIPTION_RETRY_DELAY),
        }),
        Effect.mapError(
          (cause) => new VoiceTranscriptionStepError({ detail: cause.detail, cause }),
        ),
      );
      return { status: "completed" as const, transcript };
    }).pipe(
      Effect.catchTags({
        VoiceTranscriptionStepError: (error) => failed(logContext, error.detail, error.cause),
      }),
    );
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
