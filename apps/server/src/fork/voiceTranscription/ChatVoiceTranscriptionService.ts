import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type RetryChatVoiceTranscriptionInput,
  type RetryChatVoiceTranscriptionResult,
  ServerModelDictationError,
  VOICE_TRANSCRIPTION_FAILED_ERROR_CODE,
  VOICE_TRANSCRIPTION_WS_METHODS,
  type VoiceMessageTranscriptApplyOutcome,
  type VoiceMessageTranscriptEntry,
  VoiceTranscriptionRpcError,
} from "@t3tools/contracts/fork/voiceTranscription";
import {
  isVoiceFastThreadId,
  voiceFastMessageIdOf,
  voiceFastThreadIdOf,
  voiceParentMessageIdOf,
  voiceParentThreadIdOf,
} from "@t3tools/contracts/fork/voiceDuplex";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { extractLiveVoiceContext } from "@t3tools/shared/fork/liveVoicePrompt";
import { liveVoiceSelectionsOf } from "@t3tools/shared/fork/liveVoiceSelections";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import {
  hasPendingVoiceTranscripts,
  parseTreeChatVoiceNodeId,
} from "@t3tools/shared/fork/voiceTranscription";
import { unsentManualContinuationSource } from "@t3tools/shared/orchestrationV2ManualContinuation";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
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
import { areVoiceMessagesTranscribed, loadContinuationVoiceMessages } from "./VoiceTurnDelivery.ts";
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

const sharedOutcome = (
  entry: VoiceMessageTranscriptEntry | undefined,
): VoiceMessageTranscriptApplyOutcome | undefined => {
  if (entry?.status === "completed" && entry.transcript !== undefined) {
    const { transcript, selectionOffsets } = entry;
    return {
      status: "completed",
      transcript,
      ...(selectionOffsets === undefined ? {} : { selectionOffsets }),
    };
  }
  return entry?.status === "failed" ? { status: "failed", error: entry.error ?? "" } : undefined;
};

const MAX_CONCURRENT_RECORDINGS = 4;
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
  const inFlight = new Set<string>();
  const recordingKey = (threadId: ThreadId, messageId: MessageId, attachmentId: string) =>
    `${threadId}\0${messageId}\0${attachmentId}`;

  const isWanted = (threadId: ThreadId, messageId: MessageId) =>
    parseTreeChatVoiceNodeId(messageId) !== null
      ? Effect.succeed(true)
      : projections.getMessagesById(threadId, [messageId]).pipe(
          Effect.flatMap((messages) => {
            const latestRunId = messages.get(messageId)?.runId;
            return latestRunId == null
              ? Effect.succeed(true)
              : projections
                  .getRun(threadId, latestRunId)
                  .pipe(Effect.map((run) => run === undefined || !cancelledBeforeStart(run)));
          }),
          Effect.orElseSucceed(() => true),
        );

  /** The fast voice agent's messages carry the same recordings, which are transcribed only once. */
  const parentVoiceTranscript = Effect.fnUntraced(function* (
    threadId: ThreadId,
    messageId: MessageId,
    attachmentId: string,
  ) {
    const parentThreadId = voiceParentThreadIdOf(threadId);
    const parentMessageId = voiceParentMessageIdOf(messageId);
    if (parentThreadId === undefined || parentMessageId === undefined) return undefined;
    const messages = yield* threads
      .getMessagesById(parentThreadId, [parentMessageId])
      .pipe(Effect.retry(STORE_RETRY), Effect.option);
    const parentMessage = Option.getOrUndefined(messages)?.get(parentMessageId);
    const entry = parentMessage?.voiceTranscripts?.[attachmentId];
    if (parentMessage === undefined || entry === undefined || entry.status === "completed") {
      return entry;
    }
    const parentInFlight = () =>
      inFlight.has(recordingKey(parentThreadId, parentMessageId, attachmentId));
    if (entry.status === "pending" && parentInFlight()) {
      return entry;
    }
    if (parentMessage.runId !== null && parseTreeChatVoiceNodeId(parentMessage.id) === null) {
      const parentRun = yield* projections
        .getRun(parentThreadId, parentMessage.runId)
        .pipe(Effect.retry(STORE_RETRY), Effect.option);
      if (
        Option.isNone(parentRun) ||
        (parentRun.value !== undefined && cancelledBeforeStart(parentRun.value))
      ) {
        return entry.status === "pending" && parentInFlight() ? entry : undefined;
      }
    }
    if (entry.status !== "pending") return entry;
    if (parentMessage.role !== "user") return undefined;
    const parentShell = yield* projections
      .getThreadShell(parentThreadId)
      .pipe(Effect.retry(STORE_RETRY), Effect.option);
    return (Option.isNone(parentShell) ||
      parentShell.value === null ||
      parentShell.value.deletedAt !== null) &&
      !parentInFlight()
      ? undefined
      : entry;
  });

  const transcribeNextPending = Effect.fn("ChatVoiceTranscriptionService.transcribeNextPending")(
    function* (threadId: ThreadId) {
      const projection = yield* projections
        .getThreadRecords(threadId, ["messages", "runs"], {
          messageRoles: ["user"],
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
            readonly attempt: string;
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
          const [attachmentId, entry] = pendingEntry;
          nextJob = { message, attachmentId, attempt: entry.updatedAt };
          break;
        }
      }
      if (nextJob === undefined) return false;

      const { message, attachmentId, attempt } = nextJob;
      const parentEntry = yield* parentVoiceTranscript(threadId, message.id, attachmentId);
      if (parentEntry?.status === "pending") return false;
      const attachment = message.attachments.find(
        (candidate) => candidate.type === "file" && candidate.id === attachmentId,
      );

      const key = recordingKey(threadId, message.id, attachmentId);
      const { applied, outcome } = yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          inFlight.add(key);
        }),
        () =>
          Effect.gen(function* () {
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

            const selections = liveVoiceSelectionsOf(extractLiveVoiceContext(message.context));
            const timedSelectionTimesMs =
              selections.length > 0 && selections.every((selection) => selection.atMs !== undefined)
                ? selections.map((selection) => selection.atMs!)
                : undefined;
            const resolved: VoiceMessageTranscriptApplyOutcome =
              sharedOutcome(parentEntry) ??
              // A recording sent again, as to a fast voice agent's new session, is not heard again.
              ordered
                .map((earlier) => sharedOutcome(earlier.voiceTranscripts?.[attachmentId]))
                .find((settled) => settled?.status === "completed") ??
              (yield* transcriber.transcribeAttachment({
                attachment,
                prompt: buildVoiceTranscriptionPrompt(context),
                selections:
                  timedSelectionTimesMs === undefined
                    ? undefined
                    : {
                        timesMs: timedSelectionTimesMs,
                        timedPrompt: buildVoiceTranscriptionPrompt(context, { timed: true }),
                      },
                logContext: { threadId, messageId: message.id, attachmentId },
                projectId: projection.value.thread.projectId,
                isWanted: isWanted(threadId, message.id),
              }));

            const persisted = yield* random.uuidV4().pipe(
              // The orchestrator answers a failed command's id with the same failure, so every attempt
              // needs its own.
              Effect.flatMap((attemptId) =>
                threads.dispatch({
                  type: "thread.voice-transcript.apply",
                  commandId: CommandId.make(`voice-transcript-apply:${attemptId}`),
                  threadId,
                  messageId: message.id,
                  attachmentId,
                  attempt,
                  outcome: resolved,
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
            return { applied: persisted, outcome: resolved };
          }),
        (_, exit) =>
          Effect.sync(() => {
            inFlight.delete(key);
          }).pipe(
            Effect.andThen(
              !(Exit.isSuccess(exit) && exit.value.applied) &&
                extractLiveVoiceContext(message.context)?.duplex?.track === "slow"
                ? wakeFastThread(threadId, message.id)
                : Effect.void,
            ),
          ),
      );

      if (applied && outcome.status === "completed" && message.runId !== null) {
        yield* maybeResumeVoiceFailedRun(threadId, message.id);
      }

      return applied;
    },
  );

  const maybeResumeVoiceFailedRun = Effect.fn(
    "ChatVoiceTranscriptionService.maybeResumeVoiceFailedRun",
  )(function* (threadId: ThreadId, messageId: MessageId) {
    const latest = yield* projections
      .getThreadRecords(
        threadId,
        ["runs", "attempts", "providerTurns", "turnItems", "runtimeRequests"],
        { turnItemTypes: ["error"] },
      )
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
    const needed = yield* loadContinuationVoiceMessages({
      threadId,
      runId: latestRun.id,
      source: unsentManualContinuationSource(
        { manualContinuationOfRunId: latestRun.id },
        latest.value,
      ),
      transcribed: messageId,
      projectionStore: projections,
    }).pipe(Effect.orElseSucceed(() => []));
    if (
      !needed.some((message) => message.id === messageId) ||
      !areVoiceMessagesTranscribed(needed)
    ) {
      return;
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

  const wakeFastThread = (threadId: ThreadId, userMessageId?: MessageId): Effect.Effect<void> => {
    if (isVoiceFastThreadId(threadId)) return Effect.void;
    const fastThreadId = voiceFastThreadIdOf(threadId);
    const shouldWake =
      userMessageId === undefined
        ? projections
            .getThreadShell(fastThreadId)
            .pipe(Effect.map((shell) => shell !== null && shell.deletedAt === null))
        : projections
            .getMessagesById(fastThreadId, [voiceFastMessageIdOf(userMessageId)])
            .pipe(
              Effect.map((messages) =>
                hasPendingVoiceTranscripts(
                  messages.get(voiceFastMessageIdOf(userMessageId))?.voiceTranscripts,
                ),
              ),
            );
    return shouldWake.pipe(
      Effect.orElseSucceed(() => true),
      Effect.flatMap((wake) => (wake ? transcribePending(fastThreadId) : Effect.void)),
    );
  };

  const onDomainEvent = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
    if (event.type === "run.updated") {
      if (cancelledBeforeStart(event.payload)) {
        yield* wakeFastThread(event.threadId, event.payload.userMessageId);
      }
      return;
    }
    if (event.type === "thread.deleted") {
      yield* wakeFastThread(event.threadId);
      return;
    }
    if (event.type !== "message.updated" || event.payload.role !== "user") return;
    const { context, voiceTranscripts } = event.payload;
    if (hasPendingVoiceTranscripts(voiceTranscripts)) {
      yield* transcribePending(event.threadId);
    }
    if (
      voiceTranscripts !== undefined &&
      extractLiveVoiceContext(context)?.duplex?.track === "slow" &&
      Object.values(voiceTranscripts).some((entry) => entry.status !== "pending")
    ) {
      yield* wakeFastThread(event.threadId, event.payload.id);
    }
  });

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
