import {
  ChatAttachmentId,
  CommandId,
  MessageId,
  ThreadId,
  VOICE_MESSAGE_WS_METHODS,
  VoiceMessageError,
  type VoiceMessageRetryTranscriptionInput,
  type VoiceMessageRetryTranscriptionResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import { OrchestratorV2 } from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../../serverActivation.ts";
import { transcribeAudioWithAntigravity } from "./antigravityAudioTranscriber.ts";
import { buildChatTranscriptionContext } from "./voiceContextBuilder.ts";

const TRANSCRIPTION_CONCURRENCY = 2;

export interface VoiceMessageTranscriptionServiceShape {
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  readonly retryChatVoiceAttachment: (
    input: VoiceMessageRetryTranscriptionInput,
  ) => Effect.Effect<VoiceMessageRetryTranscriptionResult, VoiceMessageError>;
}

export class VoiceMessageTranscriptionService extends Context.Service<
  VoiceMessageTranscriptionService,
  VoiceMessageTranscriptionServiceShape
>()("t3/fork/voiceMessage/VoiceMessageTranscriptionService") {}

const makeVoiceMessageTranscriptionService = Effect.fn("VoiceMessageTranscriptionService.make")(
  function* () {
    const orchestrator = yield* OrchestratorV2;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const sql = yield* SqlClient.SqlClient;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;

    const semaphore = yield* Semaphore.make(TRANSCRIPTION_CONCURRENCY);
    const inFlight = new Set<string>();

    const jobKey = (threadId: ThreadId, messageId: MessageId, attachmentId: ChatAttachmentId) =>
      `${threadId}:${messageId}:${attachmentId}`;

    const dispatchUpdate = Effect.fn("VoiceMessageTranscriptionService.dispatchUpdate")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly messageId: MessageId;
        readonly attachmentId: ChatAttachmentId;
        readonly status: "pending" | "completed" | "failed";
        readonly text?: string | undefined;
        readonly error?: string | undefined;
      }) {
        const commandId = CommandId.make(`fork:voice-transcript:${yield* random.uuidV4()}`);
        yield* orchestrator
          .dispatch({
            type: "voice.transcript.update",
            commandId,
            threadId: input.threadId,
            messageId: input.messageId,
            attachmentId: input.attachmentId,
            status: input.status,
            ...(input.text === undefined ? {} : { text: input.text }),
            ...(input.error === undefined ? {} : { error: input.error }),
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new VoiceMessageError({
                  code: "internal",
                  message: `Failed to persist voice transcript state: ${cause.message}`,
                }),
            ),
          );
      },
    );

    const runChatTranscription = Effect.fn("VoiceMessageTranscriptionService.runChatTranscription")(
      function* (threadId: ThreadId, messageId: MessageId, attachmentId: ChatAttachmentId) {
        const key = jobKey(threadId, messageId, attachmentId);
        if (inFlight.has(key)) return;
        inFlight.add(key);
        yield* Effect.ensuring(
          semaphore.withPermits(1)(
            Effect.gen(function* () {
              const projection = yield* projectionStore
                .getThreadRecords(threadId, ["messages"])
                .pipe(Effect.option);
              if (Option.isNone(projection)) return;
              const { thread, messages } = projection.value;
              if (thread.deletedAt !== null) return;

              const message = messages.find((candidate) => candidate.id === messageId);
              if (message === undefined || message.role !== "user") return;
              const entry = message.voiceTranscripts?.find(
                (candidate) => candidate.attachmentId === attachmentId,
              );
              if (entry !== undefined && entry.status !== "pending") return;

              const attachment = message.attachments.find(
                (candidate): candidate is Extract<typeof candidate, { readonly type: "file" }> =>
                  candidate.type === "file" && candidate.id === attachmentId,
              );
              if (attachment === undefined) return;

              const audioPath = resolveAttachmentPath({
                attachmentsDir: serverConfig.attachmentsDir,
                attachment,
              });
              if (audioPath === null) {
                yield* dispatchUpdate({
                  threadId,
                  messageId,
                  attachmentId,
                  status: "failed",
                  error: "Voice recording file path is invalid.",
                }).pipe(Effect.ignore);
                return;
              }

              const contextText = buildChatTranscriptionContext({
                messages,
                beforeMessageId: messageId,
              });

              const outcome = yield* transcribeAudioWithAntigravity({
                audioPath,
                mimeType: attachment.mimeType,
                contextText,
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
                Effect.result,
              );

              if (Result.isSuccess(outcome)) {
                yield* dispatchUpdate({
                  threadId,
                  messageId,
                  attachmentId,
                  status: "completed",
                  text: outcome.success,
                }).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Failed to save completed voice transcript", {
                      threadId,
                      messageId,
                      attachmentId,
                      cause,
                    }),
                  ),
                );
              } else {
                yield* dispatchUpdate({
                  threadId,
                  messageId,
                  attachmentId,
                  status: "failed",
                  error: outcome.failure.message,
                }).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Failed to save failed voice transcript state", {
                      threadId,
                      messageId,
                      attachmentId,
                      cause,
                    }),
                  ),
                );
              }
            }),
          ),
          Effect.sync(() => {
            inFlight.delete(key);
          }),
        );
      },
    );

    const schedulePendingFromMessage = (
      scope: Scope.Scope,
      message: {
        readonly threadId: ThreadId;
        readonly id: MessageId;
        readonly role: string;
        readonly voiceTranscripts?:
          | ReadonlyArray<{
              readonly attachmentId: ChatAttachmentId;
              readonly status: string;
            }>
          | undefined;
      },
    ) => {
      if (message.role !== "user" || !message.voiceTranscripts?.length) return Effect.void;
      const pending = message.voiceTranscripts.filter((entry) => entry.status === "pending");
      if (pending.length === 0) return Effect.void;
      return Effect.forEach(
        pending,
        (entry) =>
          runChatTranscription(message.threadId, message.id, entry.attachmentId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Voice transcription worker failed unexpectedly", {
                threadId: message.threadId,
                messageId: message.id,
                attachmentId: entry.attachmentId,
                cause,
              }),
            ),
            Effect.forkIn(scope),
            Effect.asVoid,
          ),
        { discard: true },
      );
    };

    const resumePendingOnStartup = Effect.fn(
      "VoiceMessageTranscriptionService.resumePendingOnStartup",
    )(function* (scope: Scope.Scope) {
      const rows = yield* sql<{
        readonly thread_id: string;
        readonly message_id: string;
        readonly attachment_id: string;
      }>`
        SELECT DISTINCT
          m.thread_id,
          m.message_id,
          json_extract(v.value, '$.attachmentId') AS attachment_id
        FROM orchestration_v2_projection_messages AS m
        INNER JOIN orchestration_v2_projection_threads AS t
          ON t.thread_id = m.thread_id
        JOIN json_each(m.payload_json, '$.voiceTranscripts') AS v
        WHERE t.deleted_at IS NULL
          AND m.role = 'user'
          AND json_type(m.payload_json, '$.voiceTranscripts') = 'array'
          AND json_extract(v.value, '$.status') = 'pending'
          AND json_type(v.value, '$.attachmentId') = 'text'
        ORDER BY m.updated_at DESC
      `.pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Failed to scan pending voice transcripts on startup", { cause }),
        ),
        Effect.orElseSucceed(() => []),
      );

      for (const row of rows) {
        yield* runChatTranscription(
          ThreadId.make(row.thread_id),
          MessageId.make(row.message_id),
          ChatAttachmentId.make(row.attachment_id),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Startup voice transcription resume failed", {
              threadId: row.thread_id,
              messageId: row.message_id,
              attachmentId: row.attachment_id,
              cause,
            }),
          ),
          Effect.forkIn(scope),
        );
      }
    });

    const start: VoiceMessageTranscriptionServiceShape["start"] = Effect.fn(
      "VoiceMessageTranscriptionService.start",
    )(function* () {
      const scope = yield* Effect.scope;
      yield* forkParked(
        Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
          event.type === "message.updated"
            ? schedulePendingFromMessage(scope, event.payload)
            : Effect.void,
        ),
      );
      yield* resumePendingOnStartup(scope).pipe(Effect.forkIn(scope));
    });

    const retryChatVoiceAttachment: VoiceMessageTranscriptionServiceShape["retryChatVoiceAttachment"] =
      Effect.fn("VoiceMessageTranscriptionService.retryChatVoiceAttachment")(function* (input) {
        yield* dispatchUpdate({
          threadId: input.threadId,
          messageId: input.messageId,
          attachmentId: input.attachmentId,
          status: "pending",
        });
        return { ok: true as const };
      });

    return {
      start,
      retryChatVoiceAttachment,
    } satisfies VoiceMessageTranscriptionServiceShape;
  },
);

export const layer = Layer.effect(
  VoiceMessageTranscriptionService,
  makeVoiceMessageTranscriptionService(),
);

export function makeVoiceMessageWsRpcHandlers(service: VoiceMessageTranscriptionServiceShape) {
  return {
    [VOICE_MESSAGE_WS_METHODS.retryTranscription]: (input: VoiceMessageRetryTranscriptionInput) =>
      service.retryChatVoiceAttachment(input),
  } as const;
}

export const orUnavailable = Effect.serviceOption(VoiceMessageTranscriptionService).pipe(
  Effect.map(
    Option.getOrElse((): VoiceMessageTranscriptionServiceShape => ({
      start: () => Effect.void,
      retryChatVoiceAttachment: () =>
        Effect.fail(
          new VoiceMessageError({
            code: "unavailable",
            message: "Voice message transcription service is unavailable.",
          }),
        ),
    })),
  ),
);
