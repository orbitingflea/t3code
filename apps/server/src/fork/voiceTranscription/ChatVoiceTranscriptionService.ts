import {
  CommandId,
  VOICE_TRANSCRIPTION_WS_METHODS,
  VoiceTranscriptionRpcError,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type RetryChatVoiceTranscriptionInput,
  type RetryChatVoiceTranscriptionResult,
  type ThreadId,
  type VoiceMessageTranscriptApplyOutcome,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  hasPendingVoiceTranscripts,
  parseTreeChatVoiceNodeId,
} from "@t3tools/shared/fork/voiceTranscription";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import { forkParked } from "../../serverActivation.ts";
import { listTreeChatNodes } from "../treeChat/TreeChatStore.ts";
import { collectChatVoiceContext, collectTreeVoiceContext } from "./voiceTranscriptionModel.ts";
import { transcribeVoiceAttachment } from "./voiceTranscriptionRunner.ts";

export class ChatVoiceTranscriptionService extends Context.Service<
  ChatVoiceTranscriptionService,
  {
    readonly retryMessage: (
      input: RetryChatVoiceTranscriptionInput,
    ) => Effect.Effect<RetryChatVoiceTranscriptionResult, VoiceTranscriptionRpcError>;
  }
>()("t3/fork/voiceTranscription/ChatVoiceTranscriptionService") {}

function compareChronological(
  left: OrchestrationV2ConversationMessage,
  right: OrchestrationV2ConversationMessage,
): number {
  const delta = DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt);
  return delta !== 0 ? delta : left.id.localeCompare(right.id);
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const hostEnv = yield* HostProcess.Environment;
  const random = yield* SecureRandom.SecureRandom;
  const pendingThreads = yield* Queue.unbounded<ThreadId>();

  const transcribeNextPending = Effect.fn("ChatVoiceTranscriptionService.transcribeNextPending")(
    function* (threadId: ThreadId) {
      const projection = yield* projections
        .getThreadRecords(threadId, ["messages", "runs"], {
          messageRoles: ["user", "assistant"],
        })
        .pipe(Effect.option);
      if (Option.isNone(projection) || projection.value.thread.deletedAt !== null) return false;

      const ordered = projection.value.messages.toSorted(compareChronological);
      const cancelledQueuedRunIds = new Set(
        projection.value.runs
          .filter((run) => run.status === "cancelled" && run.startedAt === null)
          .map((run) => run.id),
      );
      let nextJob:
        | {
            readonly message: OrchestrationV2ConversationMessage;
            readonly attachmentId: string;
            readonly treeNodeId: ReturnType<typeof parseTreeChatVoiceNodeId>;
          }
        | undefined;
      for (const message of ordered) {
        if (message.role !== "user" || message.voiceTranscripts === undefined) continue;
        const treeNodeId = parseTreeChatVoiceNodeId(message.id);
        if (
          treeNodeId === null &&
          message.runId !== null &&
          cancelledQueuedRunIds.has(message.runId)
        ) {
          continue;
        }
        const pendingEntry = Object.entries(message.voiceTranscripts).find(
          ([, entry]) => entry.status === "pending",
        );
        if (pendingEntry !== undefined) {
          nextJob = { message, attachmentId: pendingEntry[0], treeNodeId };
          break;
        }
      }
      if (nextJob === undefined) return false;

      const { message, attachmentId, treeNodeId } = nextJob;
      const attachment = message.attachments.find(
        (candidate) => candidate.type === "file" && candidate.id === attachmentId,
      );

      const context =
        treeNodeId !== null
          ? yield* listTreeChatNodes(sql, threadId).pipe(
              Effect.orElseSucceed(() => []),
              Effect.map((nodes) => collectTreeVoiceContext(nodes, treeNodeId)),
            )
          : collectChatVoiceContext(
              ordered.filter(
                (candidate) =>
                  candidate.runId === null || !cancelledQueuedRunIds.has(candidate.runId),
              ),
              message.id,
              projection.value.thread,
            );

      const outcome: VoiceMessageTranscriptApplyOutcome = yield* transcribeVoiceAttachment({
        attachment: attachment?.type === "file" ? attachment : undefined,
        context,
        logContext: { threadId, messageId: message.id, attachmentId },
        instances,
        config,
        fileSystem,
        hostEnv,
      });

      const commandId = CommandId.make(`voice-transcript-apply:${yield* random.uuidV4()}`);
      return yield* threads
        .dispatch({
          type: "thread.voice-transcript.apply",
          commandId,
          threadId,
          messageId: message.id,
          attachmentId,
          outcome,
        })
        .pipe(
          Effect.as(true),
          Effect.catch((cause) =>
            Effect.logWarning("Failed to persist chat voice transcription update", {
              threadId,
              messageId: message.id,
              attachmentId,
              cause,
            }).pipe(Effect.as(false)),
          ),
        );
    },
  );

  const worker = Effect.forever(
    Effect.gen(function* () {
      const threadId = yield* Queue.take(pendingThreads);
      if (yield* transcribeNextPending(threadId)) {
        yield* Queue.offer(pendingThreads, threadId);
      }
    }),
  );

  const recoverPending = Effect.gen(function* () {
    const rows = yield* sql<{ readonly thread_id: ThreadId }>`
      SELECT DISTINCT m.thread_id
      FROM orchestration_v2_projection_messages m
      JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
      WHERE t.deleted_at IS NULL
        AND m.role = 'user'
        AND json_type(m.payload_json, '$.voiceTranscripts') = 'object'
        AND EXISTS (
          SELECT 1
          FROM json_each(m.payload_json, '$.voiceTranscripts')
          WHERE json_extract(value, '$.status') = 'pending'
        )
    `.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Voice transcription startup recovery scan failed", { cause }).pipe(
          Effect.as([] as ReadonlyArray<{ readonly thread_id: ThreadId }>),
        ),
      ),
    );
    yield* Effect.forEach(rows, (row) => Queue.offer(pendingThreads, row.thread_id), {
      discard: true,
    });
  }).pipe(Effect.withSpan("ChatVoiceTranscriptionService.recoverPending"));

  const retryMessage: ChatVoiceTranscriptionService["Service"]["retryMessage"] = Effect.fn(
    "ChatVoiceTranscriptionService.retryMessage",
  )(function* (input) {
    const commandId = CommandId.make(`voice-transcript-retry:${yield* random.uuidV4()}`);
    const result = yield* threads
      .dispatch({
        type: "thread.voice-transcript.retry",
        commandId,
        threadId: input.threadId,
        messageId: input.messageId,
        ...(input.attachmentId === undefined ? {} : { attachmentId: input.attachmentId }),
      })
      .pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Failed to dispatch voice transcription retry", {
            threadId: input.threadId,
            messageId: input.messageId,
            cause,
          }),
        ),
        Effect.mapError(
          () =>
            new VoiceTranscriptionRpcError({
              message: "Could not retry voice transcription.",
            }),
        ),
      );

    return { retried: result.storedEvents.length > 0 };
  });

  const onDomainEvent = (event: OrchestrationV2DomainEvent) =>
    event.type === "message.updated" &&
    event.payload.role === "user" &&
    hasPendingVoiceTranscripts(event.payload.voiceTranscripts)
      ? Queue.offer(pendingThreads, event.threadId).pipe(Effect.asVoid)
      : Effect.void;

  yield* forkParked(Stream.runForEach(orchestrator.streamDomainEvents, onDomainEvent));
  yield* forkParked(worker);
  yield* forkParked(recoverPending);

  return ChatVoiceTranscriptionService.of({
    retryMessage,
  });
});

export const layer = Layer.effect(ChatVoiceTranscriptionService, make);

const unavailableError = new VoiceTranscriptionRpcError({
  message: "Voice transcription service is unavailable.",
});

const unavailableService = ChatVoiceTranscriptionService.of({
  retryMessage: Effect.fn("ChatVoiceTranscriptionService.retryMessage")(function* () {
    return yield* unavailableError;
  }),
});

export const orUnavailable: Effect.Effect<ChatVoiceTranscriptionService["Service"]> =
  Effect.serviceOption(ChatVoiceTranscriptionService).pipe(
    Effect.map(Option.getOrElse(() => unavailableService)),
  );

export const makeVoiceTranscriptionWsRpcHandlers = (
  service: ChatVoiceTranscriptionService["Service"],
) => ({
  [VOICE_TRANSCRIPTION_WS_METHODS.retryChatMessage]: (input: RetryChatVoiceTranscriptionInput) =>
    service.retryMessage(input),
});
