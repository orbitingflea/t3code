import {
  SERVER_MODEL_DICTATION_MAX_AUDIO_BYTES,
  ServerModelDictationError,
} from "@t3tools/contracts/fork/voiceTranscription";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { TreeNodeId } from "@t3tools/contracts/fork/treeChat";
import {
  decodeServerModelDictationRequest,
  NO_VOICE_DETECTED_TRANSCRIPT,
} from "@t3tools/shared/fork/voiceTranscription";
import { hasM4aHeader } from "@t3tools/shared/m4a";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { applySpeechAliases } from "../../speech/customWords.ts";
import {
  readChatVoiceContext,
  readTreeVoiceContext,
  type VoiceContextReaders,
} from "./voiceContext.ts";
import { buildVoiceTranscriptionPrompt } from "./voiceTranscriptionPrompt.ts";
import type { VoiceTranscriber } from "./voiceTranscriptionRunner.ts";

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

const failUnreadableThread =
  (threadId: ThreadId) =>
  <A, E, R>(read: Effect.Effect<A, E, R>) =>
    read.pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Could not read the thread for a dictation", { threadId, cause }),
      ),
      Effect.mapError(
        () =>
          new ServerModelDictationError({
            message: "Could not read the thread for this dictation.",
          }),
      ),
    );

export const transcribeServerModelDictation = Effect.fn("voiceTranscription.transcribeDictation")(
  function* (input: {
    readonly payload: Uint8Array;
    readonly projections: Pick<
      ProjectionStore.ProjectionStoreV2Shape,
      "getThreadRecords" | "getTimelinePage"
    >;
    readonly trees: VoiceContextReaders["trees"];
    readonly transcriber: Pick<VoiceTranscriber, "transcribeAudio">;
  }): Effect.fn.Return<string, ServerModelDictationInvalidAudioError | ServerModelDictationError> {
    const decoded = decodePayload(input.payload);
    if (Option.isNone(decoded)) return yield* new ServerModelDictationInvalidAudioError({});
    const { audio, encoding, options, context } = decoded.value;
    const preparedAudio = encodeDictationAudio(audio, encoding);
    if (preparedAudio === null) return yield* new ServerModelDictationInvalidAudioError({});

    const thread =
      context?.threadId === undefined
        ? null
        : yield* input.projections.getThreadRecords(context.threadId, []).pipe(
            Effect.map((records) => records.thread),
            Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
            failUnreadableThread(context.threadId),
          );
    const draftProjectId = context?.projectId ?? null;
    const threadProjectId = thread?.projectId ?? null;
    // A comment on a cited message belongs to the draft's project, which can differ from the cited
    // thread's. Any other dictation follows the thread, which can move to another project.
    const projectId =
      context?.messageId === undefined
        ? (threadProjectId ?? draftProjectId)
        : (draftProjectId ?? threadProjectId);
    const turns =
      thread === null || thread.deletedAt !== null || projectId !== threadProjectId
        ? []
        : context?.treeParentNodeId !== undefined
          ? yield* readTreeVoiceContext(input, thread.id, {
              id: TreeNodeId.make(context.treeParentNodeId),
              edge: "through",
            }).pipe(failUnreadableThread(thread.id))
          : yield* readChatVoiceContext(
              input,
              thread,
              context?.messageId === undefined
                ? undefined
                : { id: context.messageId, edge: "through" },
            ).pipe(failUnreadableThread(thread.id));

    const outcome = yield* input.transcriber.transcribeAudio({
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
      projectId,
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
