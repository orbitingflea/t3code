import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { VoiceMessageTranscriptApplyOutcome } from "@t3tools/contracts/fork/voiceTranscription";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import {
  DEFAULT_VOICE_TRANSCRIPTION_MODEL,
  DEFAULT_VOICE_TRANSCRIPTION_THOUGHT_LEVEL,
  isProviderDisabledForProject,
  isProviderEnabledForVoiceTranscription,
  isSilentVoiceSamples,
  isVoiceTranscriptionModelAvailable,
  NO_VOICE_DETECTED_TRANSCRIPT,
} from "@t3tools/shared/fork/voiceTranscription";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import { isAntigravitySignInRequiredError } from "../../provider/antigravityAuthSupport.ts";
import type * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import type * as ServerSettings from "../../serverSettings.ts";
import { readPcm16Wav } from "../pcm16Wav.ts";
import {
  buildVoiceTranscriptionPrompt,
  type VoiceTranscriptionContextTurn,
} from "./voiceTranscriptionModel.ts";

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

type VoiceTranscriptionInstance = Pick<
  ProviderInstance,
  "instanceId" | "driverKind" | "enabled" | "transcribeVoice"
>;

export type VoiceTranscriptionInstanceRegistry = {
  readonly listInstances: Effect.Effect<ReadonlyArray<VoiceTranscriptionInstance>>;
};

export const transcribeVoiceAudioBytes = Effect.fn("voiceTranscription.transcribeAudioBytes")(
  function* (input: {
    readonly audioBytes: Uint8Array;
    readonly mimeType: string;
    readonly prompt: string;
    readonly logContext: Readonly<Record<string, unknown>>;
    readonly instances: VoiceTranscriptionInstanceRegistry;
    readonly hostEnv: NodeJS.ProcessEnv;
    readonly projectId?: ProjectId | null | undefined;
    readonly providerRegistry?:
      | Option.Option<Pick<ProviderRegistry.ProviderRegistry["Service"], "getProviders">>
      | undefined;
    readonly serverSettings?:
      | Option.Option<Pick<ServerSettings.ServerSettingsService["Service"], "getSettings">>
      | undefined;
  }): Effect.fn.Return<VoiceMessageTranscriptApplyOutcome> {
    const defaultModel =
      input.hostEnv.T3_VOICE_TRANSCRIPTION_MODEL?.trim() || DEFAULT_VOICE_TRANSCRIPTION_MODEL;
    const defaultThoughtLevel =
      input.hostEnv.T3_VOICE_TRANSCRIPTION_THOUGHT_LEVEL?.trim() ||
      DEFAULT_VOICE_TRANSCRIPTION_THOUGHT_LEVEL;

    const wav = readPcm16Wav(input.audioBytes);
    if (wav.ok && isSilentVoiceSamples(wav)) {
      return { status: "completed" as const, transcript: NO_VOICE_DETECTED_TRANSCRIPT };
    }

    return yield* Effect.gen(function* () {
      const settings =
        input.serverSettings !== undefined && Option.isSome(input.serverSettings)
          ? yield* input.serverSettings.value.getSettings.pipe(Effect.orElseSucceed(() => null))
          : null;
      const snapshots =
        input.providerRegistry !== undefined && Option.isSome(input.providerRegistry)
          ? yield* input.providerRegistry.value.getProviders
          : undefined;
      const active = yield* input.instances.listInstances;
      const scope = { settings, projectId: input.projectId ?? null };
      const eligible = active.filter((instance) => {
        if (
          instance.driverKind !== "antigravity" ||
          !instance.enabled ||
          instance.transcribeVoice === undefined
        ) {
          return false;
        }
        if (snapshots !== undefined) {
          const snapshot = snapshots.find(
            (candidate) => candidate.instanceId === instance.instanceId,
          );
          return snapshot !== undefined && isProviderEnabledForVoiceTranscription(snapshot, scope);
        }
        if (settings !== null) {
          return !isProviderDisabledForProject(instance.instanceId, scope);
        }
        return true;
      });
      const configured = settings?.voiceTranscriptionModelSelection ?? null;
      const configuredSnapshot =
        configured === null
          ? undefined
          : snapshots?.find((candidate) => candidate.instanceId === configured.instanceId);
      const configuredTarget =
        configured === null
          ? undefined
          : eligible.find((instance) => {
              if (instance.instanceId !== configured.instanceId) return false;
              if (snapshots === undefined) return true;
              if (configuredSnapshot === undefined) return false;
              return isVoiceTranscriptionModelAvailable(configuredSnapshot, configured.model);
            });
      if (configured !== null && configuredTarget === undefined) {
        return yield* new VoiceTranscriptionStepError({
          detail:
            "The configured voice transcription model is unavailable or does not support audio input.",
        });
      }
      const target = configured !== null ? configuredTarget : eligible[0];
      const model =
        configuredTarget !== undefined && configured !== null ? configured.model : defaultModel;
      const configuredModelSnapshot =
        configuredTarget !== undefined && configured !== null
          ? configuredSnapshot?.models.find(
              (candidate) =>
                candidate.slug === configured.model ||
                candidate.aliases?.includes(configured.model) === true,
            )
          : undefined;
      const reasoningOptionId = configuredModelSnapshot?.capabilities?.optionDescriptors?.find(
        (descriptor) =>
          descriptor.type === "select" &&
          (descriptor.role === "reasoning" ||
            descriptor.id === "thought_level" ||
            descriptor.id === "thinking_level"),
      )?.id;
      const configuredThoughtLevel = configured?.options?.find(
        (option) =>
          (reasoningOptionId !== undefined && option.id === reasoningOptionId) ||
          option.id === "thought_level" ||
          option.id === "thinking_level",
      )?.value;
      const thoughtLevel =
        configuredTarget !== undefined &&
        configured !== null &&
        typeof configuredThoughtLevel === "string" &&
        configuredThoughtLevel.trim().length > 0
          ? configuredThoughtLevel.trim()
          : defaultThoughtLevel;
      const transcribeVoice = target?.transcribeVoice;
      if (transcribeVoice === undefined) {
        return yield* new VoiceTranscriptionStepError({
          detail: "No ready Antigravity provider instance is available for voice transcription.",
        });
      }
      let attempt = 0;
      const transcript = yield* Effect.suspend(() => {
        attempt += 1;
        return transcribeVoice({
          audioBytes: input.audioBytes,
          mimeType: input.mimeType,
          prompt: input.prompt,
          model,
          thoughtLevel,
        });
      }).pipe(
        Effect.tapError((cause) =>
          attempt <= VOICE_TRANSCRIPTION_MAX_RETRIES && isRetryableVoiceTranscriptionError(cause)
            ? Effect.logWarning("Voice transcription attempt failed; retrying", {
                ...input.logContext,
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
          (cause) =>
            new VoiceTranscriptionStepError({
              detail: cause.detail,
              cause,
            }),
        ),
      );
      return { status: "completed" as const, transcript };
    }).pipe(
      Effect.catchTags({
        VoiceTranscriptionStepError: (error) =>
          Effect.logWarning("Voice transcription failed", {
            ...input.logContext,
            detail: error.detail,
            ...(error.cause === undefined ? {} : { cause: error.cause }),
          }).pipe(
            Effect.as({
              status: "failed" as const,
              error: summarizeVoiceTranscriptionError(error.detail),
            }),
          ),
      }),
    );
  },
);

export const transcribeVoiceAttachment = Effect.fn("voiceTranscription.transcribeAttachment")(
  function* (input: {
    readonly attachment: ChatAttachment | undefined;
    readonly context: ReadonlyArray<VoiceTranscriptionContextTurn>;
    readonly logContext: Readonly<Record<string, unknown>>;
    readonly instances: VoiceTranscriptionInstanceRegistry;
    readonly config: ServerConfig.ServerConfig["Service"];
    readonly fileSystem: FileSystem.FileSystem;
    readonly hostEnv: NodeJS.ProcessEnv;
    readonly projectId?: ProjectId | null | undefined;
    readonly providerRegistry?:
      | Option.Option<Pick<ProviderRegistry.ProviderRegistry["Service"], "getProviders">>
      | undefined;
    readonly serverSettings?:
      | Option.Option<Pick<ServerSettings.ServerSettingsService["Service"], "getSettings">>
      | undefined;
  }): Effect.fn.Return<VoiceMessageTranscriptApplyOutcome> {
    const fail = (detail: string) =>
      Effect.logWarning("Voice transcription failed", { ...input.logContext, detail }).pipe(
        Effect.as({
          status: "failed" as const,
          error: summarizeVoiceTranscriptionError(detail),
        }),
      );
    if (input.attachment === undefined)
      return yield* fail("Voice recording attachment is missing.");
    const filePath = resolveAttachmentPath({
      attachmentsDir: input.config.attachmentsDir,
      attachment: input.attachment,
    });
    if (filePath === null) return yield* fail("Voice recording path could not be resolved.");
    const audioBytes = yield* input.fileSystem.readFile(filePath).pipe(Effect.option);
    if (Option.isNone(audioBytes)) return yield* fail("Could not read voice recording file.");
    return yield* transcribeVoiceAudioBytes({
      audioBytes: audioBytes.value,
      mimeType: input.attachment.mimeType,
      prompt: buildVoiceTranscriptionPrompt(input.context),
      logContext: input.logContext,
      instances: input.instances,
      hostEnv: input.hostEnv,
      projectId: input.projectId,
      providerRegistry: input.providerRegistry,
      serverSettings: input.serverSettings,
    });
  },
);
