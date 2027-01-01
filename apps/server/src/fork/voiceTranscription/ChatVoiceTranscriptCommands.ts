import {
  EventId,
  type MessageId,
  type NodeId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2InternalCommand,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { VoiceMessageTranscripts } from "@t3tools/contracts/fork/voiceTranscription";
import {
  chatVoiceAttachments,
  hasVoiceTranscripts,
  parseTreeChatVoiceNodeId,
} from "@t3tools/shared/fork/voiceTranscription";
import { unsentManualContinuationSource } from "@t3tools/shared/orchestrationV2ManualContinuation";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { cancelledBeforeStart } from "../../orchestration-v2/RestartBackgroundNote.ts";
import { applyVoiceTranscriptOutcome, retryVoiceTranscripts } from "./voiceTranscripts.ts";
import { loadContinuationVoiceMessages } from "./VoiceTurnDelivery.ts";

type VoiceTranscriptCommand = Extract<
  OrchestrationV2InternalCommand,
  { readonly type: "thread.voice-transcript.apply" | "thread.voice-transcript.retry" }
>;

type EmitEvent<EEmit> = (event: {
  readonly type: "message.updated";
  readonly threadId: ThreadId;
  readonly runId?: RunId;
  readonly nodeId?: NodeId;
  readonly occurredAt: DateTime.Utc;
  readonly payload: OrchestrationV2ConversationMessage;
}) => Effect.Effect<unknown, EEmit>;

const updateVoiceTranscripts = Effect.fn("ChatVoiceTranscriptCommands.updateVoiceTranscripts")(
  function* <EEmit, EProj>(input: {
    readonly threadId: ThreadId;
    readonly messageIds: ReadonlyArray<MessageId>;
    readonly skipCancelledBeforeStart?: boolean;
    readonly update: (
      message: OrchestrationV2ConversationMessage,
      now: number,
    ) => VoiceMessageTranscripts | null;
    readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
    readonly emit: EmitEvent<EEmit>;
    readonly onProjectionError: (cause: unknown) => EProj;
  }) {
    const { threadId, emit } = input;
    const { messages } = yield* input.projectionStore
      .getThreadRecords(threadId, ["messages"], { messageIds: input.messageIds })
      .pipe(Effect.mapError(input.onProjectionError));
    const runIds =
      input.skipCancelledBeforeStart === true
        ? messages.flatMap((message) =>
            parseTreeChatVoiceNodeId(message.id) === null && message.runId !== null
              ? [message.runId]
              : [],
          )
        : [];
    const cancelledRunIds =
      runIds.length === 0
        ? new Set<RunId>()
        : new Set(
            (yield* input.projectionStore
              .getThreadRecords(threadId, ["runs"], { runIds })
              .pipe(Effect.mapError(input.onProjectionError))).runs
              .filter(cancelledBeforeStart)
              .map((run) => run.id),
          );
    const now = yield* DateTime.now;
    const updatedMessages: Array<OrchestrationV2ConversationMessage> = [];

    for (const message of messages) {
      if (
        message.role !== "user" ||
        (!hasVoiceTranscripts(message.voiceTranscripts) &&
          chatVoiceAttachments(message).length === 0)
      ) {
        continue;
      }
      if (
        parseTreeChatVoiceNodeId(message.id) === null &&
        message.runId !== null &&
        cancelledRunIds.has(message.runId)
      ) {
        continue;
      }
      const updated = input.update(message, DateTime.toEpochMillis(now));
      if (updated === null) continue;

      const updatedMessage: OrchestrationV2ConversationMessage = {
        ...message,
        voiceTranscripts: updated,
      };
      updatedMessages.push(updatedMessage);
      yield* emit({
        type: "message.updated",
        threadId,
        ...(message.runId === null ? {} : { runId: message.runId }),
        ...(message.nodeId === null ? {} : { nodeId: message.nodeId }),
        occurredAt: now,
        payload: updatedMessage,
      });
    }
    return updatedMessages;
  },
);

const isVoiceUserTurnItem = (
  item: Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>,
): boolean => hasVoiceTranscripts(item.voiceTranscripts) || chatVoiceAttachments(item).length > 0;

/** Mirrors committed voice transcripts onto user_message turn items inside the write transaction. */
export const syncVoiceTranscriptTurnItemEvents = Effect.fn(
  "ChatVoiceTranscriptCommands.syncVoiceTranscriptTurnItemEvents",
)(function* (
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
  projectionStore: Pick<
    ProjectionStore.ProjectionStoreV2["Service"],
    "getThreadRecords" | "getMessagesById"
  >,
) {
  let hasCandidate = false;
  for (const event of events) {
    if (
      (event.type === "message.updated" &&
        event.payload.role === "user" &&
        hasVoiceTranscripts(event.payload.voiceTranscripts)) ||
      (event.type === "turn-item.updated" &&
        event.payload.type === "user_message" &&
        isVoiceUserTurnItem(event.payload))
    ) {
      hasCandidate = true;
      break;
    }
  }
  if (!hasCandidate) return events;

  const messageIdsInBatch = new Set<MessageId>();
  const userTurnItemMessageIdsInBatch = new Set<MessageId>();
  const standaloneVoiceMessageIdsByThread = new Map<ThreadId, Array<MessageId>>();
  for (const event of events) {
    if (event.type === "message.updated" && event.payload.role === "user") {
      messageIdsInBatch.add(event.payload.id);
    } else if (event.type === "turn-item.updated" && event.payload.type === "user_message") {
      userTurnItemMessageIdsInBatch.add(event.payload.messageId);
    }
  }
  for (const event of events) {
    if (
      event.type === "turn-item.updated" &&
      event.payload.type === "user_message" &&
      isVoiceUserTurnItem(event.payload) &&
      !messageIdsInBatch.has(event.payload.messageId)
    ) {
      const ids = standaloneVoiceMessageIdsByThread.get(event.threadId) ?? [];
      ids.push(event.payload.messageId);
      standaloneVoiceMessageIdsByThread.set(event.threadId, ids);
    }
  }

  const storedMessagesByThread = new Map<
    ThreadId,
    ReadonlyMap<MessageId, OrchestrationV2ConversationMessage>
  >();
  for (const [threadId, messageIds] of standaloneVoiceMessageIdsByThread) {
    storedMessagesByThread.set(
      threadId,
      yield* projectionStore.getMessagesById(threadId, messageIds),
    );
  }

  let result: OrchestrationV2DomainEvent[] | undefined;
  for (const [index, event] of events.entries()) {
    if (
      event.type === "message.updated" &&
      event.payload.role === "user" &&
      hasVoiceTranscripts(event.payload.voiceTranscripts) &&
      !userTurnItemMessageIdsInBatch.has(event.payload.id)
    ) {
      const { turnItems } = yield* projectionStore
        .getThreadRecords(event.threadId, ["turnItems"], {
          firstUserMessageItemForMessageId: event.payload.id,
        })
        .pipe(
          Effect.catchTags({
            ProjectionStoreThreadNotFoundError: () => Effect.succeed({ turnItems: [] }),
          }),
        );
      const userTurnItem = turnItems[0];
      if (userTurnItem?.type === "user_message") {
        result ??= events.slice(0, index);
        result.push(event);
        const { runId: _runId, nodeId: _nodeId, ...baseEvent } = event;
        result.push({
          ...baseEvent,
          id: EventId.make(`${event.id}:voice-transcript`),
          type: "turn-item.updated",
          ...(userTurnItem.runId === null ? {} : { runId: userTurnItem.runId }),
          ...(userTurnItem.nodeId === null ? {} : { nodeId: userTurnItem.nodeId }),
          payload: {
            ...userTurnItem,
            voiceTranscripts: event.payload.voiceTranscripts,
          },
        });
        continue;
      }
    } else if (
      event.type === "turn-item.updated" &&
      event.payload.type === "user_message" &&
      isVoiceUserTurnItem(event.payload) &&
      !messageIdsInBatch.has(event.payload.messageId)
    ) {
      const storedMessage = storedMessagesByThread
        .get(event.threadId)
        ?.get(event.payload.messageId);
      if (storedMessage?.role === "user") {
        if (storedMessage.voiceTranscripts !== undefined) {
          result ??= events.slice(0, index);
          result.push({
            ...event,
            payload: {
              ...event.payload,
              voiceTranscripts: storedMessage.voiceTranscripts,
            },
          });
          continue;
        }
        if (event.payload.voiceTranscripts !== undefined) {
          result ??= events.slice(0, index);
          const { voiceTranscripts: _stale, ...withoutVoiceTranscripts } = event.payload;
          result.push({
            ...event,
            payload: withoutVoiceTranscripts,
          });
          continue;
        }
      }
    }
    result?.push(event);
  }
  return result ?? events;
});

export const dispatchChatVoiceTranscriptCommand = Effect.fn("ChatVoiceTranscriptCommands.dispatch")(
  function* <EEmit, EProj>(input: {
    readonly command: VoiceTranscriptCommand;
    readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
    readonly emit: EmitEvent<EEmit>;
    readonly onProjectionError: (cause: unknown) => EProj;
  }) {
    const { command, ...rest } = input;
    return yield* updateVoiceTranscripts({
      ...rest,
      threadId: command.threadId,
      messageIds: [command.messageId],
      skipCancelledBeforeStart: command.type === "thread.voice-transcript.retry",
      update: (message, now) =>
        command.type === "thread.voice-transcript.apply"
          ? applyVoiceTranscriptOutcome({
              voiceTranscripts: message.voiceTranscripts,
              attachmentId: command.attachmentId,
              attempt: command.attempt,
              outcome: command.outcome,
              now,
            })
          : retryVoiceTranscripts({
              message,
              attachmentId: command.attachmentId,
              now,
            }),
    });
  },
);

/** Transcribes again whatever is unfinished in the messages that the resumed run needs. */
export const retryVoiceFailedManualContinuation = Effect.fn(
  "ChatVoiceTranscriptCommands.retryVoiceFailedManualContinuation",
)(function* <EEmit, EProj>(input: {
  readonly threadId: ThreadId;
  readonly manualContinuationOfRunId: RunId;
  readonly projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "providerTurns">;
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly emit: EmitEvent<EEmit>;
  readonly onProjectionError: (cause: unknown) => EProj;
}) {
  const { manualContinuationOfRunId, projection, ...rest } = input;
  const messages = yield* loadContinuationVoiceMessages({
    threadId: input.threadId,
    runId: manualContinuationOfRunId,
    source: unsentManualContinuationSource({ manualContinuationOfRunId }, projection),
    projectionStore: input.projectionStore,
  }).pipe(Effect.mapError(input.onProjectionError));
  yield* updateVoiceTranscripts({
    ...rest,
    messageIds: messages.map((message) => message.id),
    skipCancelledBeforeStart: true,
    update: (message, now) =>
      retryVoiceTranscripts({
        message,
        now,
      }),
  });
});
