import type { ChatAttachment, VoiceMessageTranscriptApplyOutcome } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import {
  buildVoiceTranscriptionPrompt,
  type VoiceTranscriptionContextTurn,
} from "./voiceTranscriptionModel.ts";

const DEFAULT_MODEL = "gemini-helium";
const DEFAULT_THOUGHT_LEVEL = "medium";
const MAX_ERROR_MESSAGE_CHARS = 300;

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

export const transcribeVoiceAttachment = Effect.fn("voiceTranscription.transcribeAttachment")(
  function* (input: {
    readonly attachment: ChatAttachment | undefined;
    readonly context: ReadonlyArray<VoiceTranscriptionContextTurn>;
    readonly logContext: Readonly<Record<string, unknown>>;
    readonly instances: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"];
    readonly config: ServerConfig.ServerConfig["Service"];
    readonly fileSystem: FileSystem.FileSystem;
    readonly hostEnv: NodeJS.ProcessEnv;
  }): Effect.fn.Return<VoiceMessageTranscriptApplyOutcome> {
    const model = input.hostEnv.T3_VOICE_TRANSCRIPTION_MODEL?.trim() || DEFAULT_MODEL;
    const thoughtLevel =
      input.hostEnv.T3_VOICE_TRANSCRIPTION_THOUGHT_LEVEL?.trim() || DEFAULT_THOUGHT_LEVEL;

    return yield* Effect.gen(function* () {
      if (input.attachment === undefined) {
        return yield* new VoiceTranscriptionStepError({
          detail: "Voice recording attachment is missing.",
        });
      }
      const filePath = resolveAttachmentPath({
        attachmentsDir: input.config.attachmentsDir,
        attachment: input.attachment,
      });
      if (filePath === null) {
        return yield* new VoiceTranscriptionStepError({
          detail: "Voice recording path could not be resolved.",
        });
      }
      const audioBytes = yield* input.fileSystem.readFile(filePath).pipe(
        Effect.mapError(
          (cause) =>
            new VoiceTranscriptionStepError({
              detail: "Could not read voice recording file.",
              cause,
            }),
        ),
      );
      const active = yield* input.instances.listInstances;
      const target = active.find(
        (instance) =>
          instance.driverKind === "antigravity" &&
          instance.enabled &&
          instance.transcribeVoice !== undefined,
      );
      if (target?.transcribeVoice === undefined) {
        return yield* new VoiceTranscriptionStepError({
          detail: "No enabled Antigravity provider instance is available for voice transcription.",
        });
      }
      const transcript = yield* target
        .transcribeVoice({
          audioBytes,
          mimeType: input.attachment.mimeType,
          prompt: buildVoiceTranscriptionPrompt(input.context),
          model,
          thoughtLevel,
        })
        .pipe(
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
