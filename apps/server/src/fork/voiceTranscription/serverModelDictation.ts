import {
  SERVER_MODEL_DICTATION_MAX_AUDIO_BYTES,
  ServerModelDictationError,
} from "@t3tools/contracts/fork/voiceTranscription";
import { TreeNodeId } from "@t3tools/contracts/fork/treeChat";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  decodeServerModelDictationRequest,
  NO_VOICE_DETECTED_TRANSCRIPT,
} from "@t3tools/shared/fork/voiceTranscription";
import { hasM4aHeader } from "@t3tools/shared/m4a";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { cancelledBeforeStart } from "../../orchestration-v2/RestartBackgroundNote.ts";
import type * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import type * as ServerSettings from "../../serverSettings.ts";
import { applySpeechAliases } from "../../speech/customWords.ts";
import { listTreeChatNodes } from "../treeChat/TreeChatStore.ts";
import {
  buildVoiceTranscriptionPrompt,
  collectChatVoiceContext,
  collectTreeVoiceContext,
  type VoiceTranscriptionContextTurn,
} from "./voiceTranscriptionModel.ts";
import {
  transcribeVoiceAudioBytes,
  type VoiceTranscriptionInstanceRegistry,
} from "./voiceTranscriptionRunner.ts";

export class ServerModelDictationInvalidAudioError extends Schema.TaggedError<ServerModelDictationInvalidAudioError>()(
  "ServerModelDictationInvalidAudioError",
  {},
) {}

const decodePayload = Option.liftThrowable(decodeServerModelDictationRequest);

function encodeDictationAudio(audio: Uint8Array, encoding: "float32" | "pcm16" | "m4a") {
  if (audio.byteLength === 0) return null;
  if (encoding === "m4a") {
    return audio.byteLength <= SERVER_MODEL_DICTATION_MAX_AUDIO_BYTES && hasM4aHeader(audio)
      ? { audioBytes: audio, mimeType: "audio/mp4" }
      : null;
  }
  if (encoding === "pcm16") {
    return audio.byteLength % 2 === 0 &&
      44 + audio.byteLength <= SERVER_MODEL_DICTATION_MAX_AUDIO_BYTES
      ? { audioBytes: encodeSpeechWav({ s16le: audio }), mimeType: "audio/wav" }
      : null;
  }
  if (
    audio.byteLength % 4 !== 0 ||
    44 + audio.byteLength / 2 > SERVER_MODEL_DICTATION_MAX_AUDIO_BYTES
  ) {
    return null;
  }
  const aligned = audio.byteOffset % 4 === 0 ? audio : Uint8Array.from(audio);
  const samples = new Float32Array(aligned.buffer, aligned.byteOffset, aligned.byteLength / 4);
  return { audioBytes: encodeSpeechWav(samples), mimeType: "audio/wav" };
}

export type DictationThreadRecordsReader = {
  readonly getThreadRecords: (
    threadId: ThreadId,
    fields: ReadonlyArray<"messages" | "runs">,
    options?: { readonly messageRoles: ReadonlyArray<"user" | "assistant"> },
  ) => Effect.Effect<
    {
      readonly thread: { readonly projectId: ProjectId; readonly deletedAt: unknown };
      readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
      readonly runs?: ReadonlyArray<OrchestrationV2Run>;
    },
    Effect.Error<ReturnType<ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"]>>
  >;
};

export const transcribeServerModelDictation = Effect.fn("voiceTranscription.transcribeDictation")(
  function* (input: {
    readonly payload: Uint8Array;
    readonly sql: SqlClient.SqlClient;
    readonly projections: DictationThreadRecordsReader;
    readonly instances: VoiceTranscriptionInstanceRegistry;
    readonly hostEnv: NodeJS.ProcessEnv;
    readonly providerRegistry: Option.Option<
      Pick<ProviderRegistry.ProviderRegistry["Service"], "getProviders">
    >;
    readonly serverSettings: Option.Option<
      Pick<ServerSettings.ServerSettingsService["Service"], "getSettings">
    >;
  }): Effect.fn.Return<string, ServerModelDictationInvalidAudioError | ServerModelDictationError> {
    const decoded = decodePayload(input.payload);
    if (Option.isNone(decoded)) return yield* new ServerModelDictationInvalidAudioError({});
    const { audio, encoding, options, context } = decoded.value;
    const preparedAudio = encodeDictationAudio(audio, encoding);
    if (preparedAudio === null) return yield* new ServerModelDictationInvalidAudioError({});

    let turns: ReadonlyArray<VoiceTranscriptionContextTurn> = [];
    let projectId: ProjectId | null = context?.projectId ?? null;
    if (context?.threadId !== undefined) {
      const projection = yield* (
        context.treeParentNodeId !== undefined
          ? input.projections.getThreadRecords(context.threadId, [])
          : input.projections.getThreadRecords(context.threadId, ["messages", "runs"], {
              messageRoles: ["user", "assistant"],
            })
      ).pipe(Effect.option);
      if (
        Option.isSome(projection) &&
        projection.value.thread.deletedAt === null &&
        (projectId === null || projection.value.thread.projectId === projectId)
      ) {
        projectId = projection.value.thread.projectId;
        if (context.treeParentNodeId !== undefined) {
          turns = yield* listTreeChatNodes(input.sql, context.threadId).pipe(
            Effect.orElseSucceed(() => []),
            Effect.map((nodes) =>
              collectTreeVoiceContext(nodes, TreeNodeId.make(context.treeParentNodeId!), {
                inclusive: true,
              }),
            ),
          );
        } else {
          const hiddenRunIds = new Set(
            (projection.value.runs ?? [])
              .filter((run) => cancelledBeforeStart(run) || run.status === "rolled_back")
              .map((run) => run.id),
          );
          const visible = (projection.value.messages ?? []).filter(
            (candidate) => candidate.runId === null || !hiddenRunIds.has(candidate.runId),
          );
          turns = collectChatVoiceContext(visible, context.messageId, { inclusive: true });
        }
      }
    }

    const outcome = yield* transcribeVoiceAudioBytes({
      audioBytes: preparedAudio.audioBytes,
      mimeType: preparedAudio.mimeType,
      prompt: buildVoiceTranscriptionPrompt(turns, {
        quotedText: context?.quotedText,
        language: options.speechLanguage,
        customWords: options.speechCustomWords,
        hints: options.speechHints,
        removeFillerWords: options.speechRemoveFillerWords,
        correctionWord: options.speechCorrectionWord,
      }),
      logContext: {
        kind: "dictation",
        ...(context?.threadId !== undefined ? { threadId: context.threadId } : {}),
      },
      instances: input.instances,
      hostEnv: input.hostEnv,
      projectId,
      providerRegistry: input.providerRegistry,
      serverSettings: input.serverSettings,
    });
    if (outcome.status === "failed") {
      return yield* new ServerModelDictationError({ message: outcome.error });
    }
    if (outcome.transcript === NO_VOICE_DETECTED_TRANSCRIPT) {
      return "";
    }
    return applySpeechAliases(outcome.transcript, options.speechCustomWords);
  },
);
