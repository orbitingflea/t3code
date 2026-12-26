import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type RetryChatVoiceTranscriptionInput,
  type RetryChatVoiceTranscriptionResult,
  ServerModelDictationError,
  VOICE_TRANSCRIPTION_FAILED_ERROR_CODE,
  VOICE_TRANSCRIPTION_WS_METHODS,
  type VoiceMessageTranscriptApplyOutcome,
  VoiceTranscriptionRpcError,
} from "@t3tools/contracts/fork/voiceTranscription";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import {
  hasChatVoiceAttachments,
  hasPendingVoiceTranscripts,
  isChatVoiceAttachment,
  parseTreeChatVoiceNodeId,
} from "@t3tools/shared/fork/voiceTranscription";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { cancelledBeforeStart } from "../../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../../serverActivation.ts";
import * as TreeChatService from "../treeChat/TreeChatService.ts";
import { readChatVoiceContext, readTreeVoiceContext } from "./voiceContext.ts";
import { buildVoiceTranscriptionPrompt } from "./voiceTranscriptionPrompt.ts";
import { makeVoiceTranscriber } from "./voiceTranscriptionRunner.ts";
import { unansweredEarlierRunIds } from "./voiceHandoffHistory.ts";
import { precedingVoiceMessageIds } from "./VoiceTurnDelivery.ts";
import {
  ServerModelDictationInvalidAudioError,
  transcribeServerModelDictation,
} from "./serverModelDictation.ts";

export class ChatVoiceTranscriptionService extends Context.Service<
  ChatVoiceTranscriptionService,
  {
    readonly retryMessage: (
      input: RetryChatVoiceTranscriptionInput,
    ) => Effect.Effect<RetryChatVoiceTranscriptionResult, VoiceTranscriptionRpcError>;
    readonly transcribeDictation: (
      payload: Uint8Array,
    ) => Effect.Effect<string, ServerModelDictationInvalidAudioError | ServerModelDictationError>;
  }
>()("t3/fork/voiceTranscription/ChatVoiceTranscriptionService") {}

function compareChronological(
  left: OrchestrationV2ConversationMessage,
  right: OrchestrationV2ConversationMessage,
): number {
  const delta = DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt);
  return delta !== 0 ? delta : left.id.localeCompare(right.id);
}

const MAX_CONCURRENT_RECORDINGS = 4;
/** A turn waits for its recording without a time limit, so one bad read or write must not end the work. */
const STORE_RETRY = { times: 3, schedule: Schedule.spaced("1 second") };

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const trees = yield* TreeChatService.TreeChatService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const transcriber = yield* makeVoiceTranscriber;
  const random = yield* SecureRandom.SecureRandom;
  const threadQueues = yield* KeyedLock.makeRunner<ThreadId>();
  const recordingSlots = yield* Semaphore.make(MAX_CONCURRENT_RECORDINGS);

  const isWanted = (threadId: ThreadId, message: OrchestrationV2ConversationMessage) =>
    message.runId === null || parseTreeChatVoiceNodeId(message.id) !== null
      ? Effect.succeed(true)
      : projections.getRun(threadId, message.runId).pipe(
          Effect.map((run) => run === undefined || !cancelledBeforeStart(run)),
          Effect.orElseSucceed(() => true),
        );

  const transcribeNextPending = Effect.fn("ChatVoiceTranscriptionService.transcribeNextPending")(
    function* (threadId: ThreadId) {
      const projection = yield* projections
        .getThreadRecords(threadId, ["messages", "runs"], {
          messageRoles: ["user", "assistant"],
        })
        .pipe(Effect.retry(STORE_RETRY), Effect.option);
      if (Option.isNone(projection) || projection.value.thread.deletedAt !== null) return false;

      const cancelledRunIds = new Set(
        projection.value.runs.filter(cancelledBeforeStart).map((run) => run.id),
      );
      const ordered = projection.value.messages.toSorted(compareChronological);
      let nextJob:
        | {
            readonly message: OrchestrationV2ConversationMessage;
            readonly attachmentId: string;
          }
        | undefined;
      for (const message of ordered) {
        if (message.role !== "user" || message.voiceTranscripts === undefined) continue;
        if (
          parseTreeChatVoiceNodeId(message.id) === null &&
          message.runId !== null &&
          cancelledRunIds.has(message.runId)
        ) {
          continue;
        }
        const pendingEntry = Object.entries(message.voiceTranscripts).find(
          ([, entry]) => entry.status === "pending",
        );
        if (pendingEntry !== undefined) {
          nextJob = { message, attachmentId: pendingEntry[0] };
          break;
        }
      }
      if (nextJob === undefined) return false;

      const { message, attachmentId } = nextJob;
      const attachment = message.attachments.find(
        (candidate) => candidate.type === "file" && candidate.id === attachmentId,
      );

      const treeNodeId = parseTreeChatVoiceNodeId(message.id);
      const withoutContext = (cause: unknown) =>
        Effect.logWarning("Transcribing a chat voice message without its conversation", {
          threadId,
          messageId: message.id,
          cause,
        }).pipe(Effect.as([]));
      const context =
        treeNodeId !== null
          ? yield* readTreeVoiceContext({ trees }, threadId, {
              id: treeNodeId,
              edge: "before",
            }).pipe(Effect.catch(withoutContext))
          : yield* readChatVoiceContext({ projections }, projection.value.thread, {
              id: message.id,
              edge: "before",
            }).pipe(Effect.catch(withoutContext));

      const outcome: VoiceMessageTranscriptApplyOutcome = yield* transcriber.transcribeAttachment({
        attachment: attachment?.type === "file" ? attachment : undefined,
        prompt: buildVoiceTranscriptionPrompt(context),
        logContext: { threadId, messageId: message.id, attachmentId },
        projectId: projection.value.thread.projectId,
        isWanted: isWanted(threadId, message),
      });

      const applied = yield* random.uuidV4().pipe(
        // The orchestrator answers a failed command's id with the same failure, so every attempt
        // needs its own.
        Effect.flatMap((attemptId) =>
          threads.dispatch({
            type: "thread.voice-transcript.apply",
            commandId: CommandId.make(`voice-transcript-apply:${attemptId}`),
            threadId,
            messageId: message.id,
            attachmentId,
            outcome,
          }),
        ),
        Effect.retry(STORE_RETRY),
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

      if (applied && outcome.status === "completed" && message.runId !== null) {
        yield* maybeResumeVoiceFailedRun(threadId, message.id, message.runId);
      }

      return applied;
    },
  );

  const maybeResumeVoiceFailedRun = Effect.fn(
    "ChatVoiceTranscriptionService.maybeResumeVoiceFailedRun",
  )(function* (
    threadId: ThreadId,
    messageId: MessageId,
    messageRunId: NonNullable<OrchestrationV2ConversationMessage["runId"]>,
  ) {
    const latest = yield* projections
      .getThreadRecords(threadId, ["messages", "runs", "turnItems", "runtimeRequests"], {
        messageIds: [messageId],
        turnItemTypes: ["error"],
      })
      .pipe(Effect.option);
    const now = yield* DateTime.now;
    if (
      Option.isNone(latest) ||
      latest.value.thread.deletedAt !== null ||
      latest.value.thread.archivedAt !== null ||
      latest.value.thread.settledAt !== null ||
      latest.value.thread.settledOverride === "settled" ||
      (latest.value.thread.snoozedUntil != null &&
        DateTime.toEpochMillis(latest.value.thread.snoozedUntil) > DateTime.toEpochMillis(now)) ||
      latest.value.runtimeRequests.some((request) => request.status === "pending")
    ) {
      return;
    }
    const updatedMessage = latest.value.messages.find((candidate) => candidate.id === messageId);
    if (
      updatedMessage?.voiceTranscripts === undefined ||
      Object.values(updatedMessage.voiceTranscripts).some((entry) => entry.status !== "completed")
    ) {
      return;
    }
    const latestRun = latestExecutedRun(latest.value.runs);
    if (
      latestRun === null ||
      latestRun.status !== "failed" ||
      latest.value.thread.providerInstanceId !== latestRun.providerInstanceId ||
      latest.value.thread.modelSelection.instanceId !== latestRun.modelSelection.instanceId ||
      latest.value.thread.modelSelection.model !== latestRun.modelSelection.model
    ) {
      return;
    }
    const failure = latestRootProviderFailure(latestRun, latest.value.turnItems);
    if (failure?.code !== VOICE_TRANSCRIPTION_FAILED_ERROR_CODE) return;
    const resumedRuns = [latestRun];
    for (
      let parentId = latestRun.manualContinuationOfRunId;
      parentId !== undefined;
      parentId = resumedRuns.at(-1)?.manualContinuationOfRunId
    ) {
      const parent = latest.value.runs.find((run) => run.id === parentId);
      if (parent === undefined) break;
      resumedRuns.push(parent);
    }
    if (!resumedRuns.some((run) => run.id === messageRunId)) {
      const resumed = yield* projections
        .getThreadRecords(threadId, ["messages"], {
          messageIds: resumedRuns.map((run) => run.userMessageId),
        })
        .pipe(Effect.option);
      let waitedForMessage =
        Option.isSome(resumed) &&
        resumed.value.messages.some((message) =>
          precedingVoiceMessageIds(message).includes(messageId),
        );
      if (!waitedForMessage) {
        const earlierRunIds = unansweredEarlierRunIds(latestRun, { runs: latest.value.runs });
        if (earlierRunIds.includes(messageRunId)) {
          const runsById = new Map(latest.value.runs.map((run) => [run.id, run]));
          const earlierMessageIds = earlierRunIds.flatMap((id) => {
            const run = runsById.get(id);
            return run === undefined ? [] : [run.userMessageId];
          });
          const earlierMessages = yield* projections
            .getThreadRecords(threadId, ["messages"], { messageIds: earlierMessageIds })
            .pipe(Effect.option);
          waitedForMessage =
            Option.isSome(earlierMessages) &&
            earlierMessages.value.messages.every(
              (message) =>
                !hasChatVoiceAttachments(message.attachments) ||
                message.attachments
                  .filter(isChatVoiceAttachment)
                  .every(
                    (attachment) =>
                      message.voiceTranscripts?.[attachment.id]?.status === "completed",
                  ),
            );
        }
      }
      if (!waitedForMessage) return;
    }
    yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`voice-transcript-resume:${yield* random.uuidV4()}`),
        threadId,
        messageId: MessageId.make(`voice-transcript-resume:${yield* random.uuidV4()}`),
        text: "",
        attachments: [],
        manualContinuationOfRunId: latestRun.id,
        dispatchMode: { type: "start_immediately" },
        createdBy: "system",
        creationSource: "server",
      })
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to auto-resume run after voice transcription retry", {
            threadId,
            messageId,
            runId: latestRun.id,
            cause,
          }),
        ),
      );
  });

  /** One thread's recordings run in order, because each prompt quotes the transcripts before it. */
  const transcribePending = (threadId: ThreadId) =>
    threadQueues.run(
      threadId,
      recordingSlots
        .withPermit(transcribeNextPending(threadId))
        .pipe(
          Effect.repeat({ while: (progressed) => progressed }),
          Effect.ignoreCause({ log: true, message: "Voice transcription stopped for a thread" }),
        ),
    );

  const recoverPending = Effect.gen(function* () {
    const rows = yield* sql<{ readonly thread_id: ThreadId }>`
      SELECT DISTINCT m.thread_id
      FROM orchestration_v2_projection_messages m
      JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
      WHERE t.deleted_at IS NULL
        AND m.role = 'user'
        AND json_valid(m.payload_json)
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
    yield* Effect.forEach(rows, (row) => transcribePending(row.thread_id), { discard: true });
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
      ? transcribePending(event.threadId)
      : Effect.void;

  const transcribeDictation: ChatVoiceTranscriptionService["Service"]["transcribeDictation"] = (
    payload,
  ) => transcribeServerModelDictation({ payload, projections, trees, transcriber });

  yield* forkParked(Stream.runForEach(orchestrator.streamDomainEvents, onDomainEvent));
  yield* forkParked(recoverPending);

  return ChatVoiceTranscriptionService.of({
    retryMessage,
    transcribeDictation,
  });
});

export const layer = Layer.effect(ChatVoiceTranscriptionService, make);

const unavailableError = new VoiceTranscriptionRpcError({
  message: "Voice transcription service is unavailable.",
});

const unavailableDictationError = new ServerModelDictationError({
  message: "Voice transcription service is unavailable.",
});

const unavailableService = ChatVoiceTranscriptionService.of({
  retryMessage: Effect.fn("ChatVoiceTranscriptionService.retryMessage")(function* () {
    return yield* unavailableError;
  }),
  transcribeDictation: Effect.fn("ChatVoiceTranscriptionService.transcribeDictation")(function* () {
    return yield* unavailableDictationError;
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
