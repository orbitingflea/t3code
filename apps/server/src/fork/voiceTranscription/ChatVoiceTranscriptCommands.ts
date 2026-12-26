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
  applyVoiceTranscriptOutcome,
  hasChatVoiceAttachments,
  hasVoiceTranscripts,
  retryVoiceTranscripts,
} from "@t3tools/shared/fork/voiceTranscription";
import { unsentManualContinuationSource } from "@t3tools/shared/orchestrationV2ManualContinuation";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { loadRecentUnansweredRuns, precedingVoiceMessageIds } from "./VoiceTurnDelivery.ts";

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
    readonly update: (
      voiceTranscripts: VoiceMessageTranscripts | undefined,
      nowIso: string,
    ) => VoiceMessageTranscripts | null;
    readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
    readonly emit: EmitEvent<EEmit>;
    readonly onProjectionError: (cause: unknown) => EProj;
  }) {
    const { threadId, emit } = input;
    const { messages } = yield* input.projectionStore
      .getThreadRecords(threadId, ["messages"], { messageIds: input.messageIds })
      .pipe(Effect.mapError(input.onProjectionError));
    const now = yield* DateTime.now;

    for (const message of messages) {
      if (message.role !== "user" || !hasVoiceTranscripts(message.voiceTranscripts)) continue;
      const updated = input.update(message.voiceTranscripts, DateTime.formatIso(now));
      if (updated === null) continue;

      yield* emit({
        type: "message.updated",
        threadId,
        ...(message.runId === null ? {} : { runId: message.runId }),
        ...(message.nodeId === null ? {} : { nodeId: message.nodeId }),
        occurredAt: now,
        payload: {
          ...message,
          voiceTranscripts: updated,
        },
      });
    }
  },
);

const isVoiceUserTurnItem = (
  item: Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>,
): boolean =>
  hasVoiceTranscripts(item.voiceTranscripts) || hasChatVoiceAttachments(item.attachments);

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
    yield* updateVoiceTranscripts({
      ...rest,
      threadId: command.threadId,
      messageIds: [command.messageId],
      update: (voiceTranscripts, nowIso) =>
        command.type === "thread.voice-transcript.apply"
          ? applyVoiceTranscriptOutcome({
              voiceTranscripts,
              attachmentId: command.attachmentId,
              outcome: command.outcome,
              nowIso,
            })
          : retryVoiceTranscripts({
              voiceTranscripts,
              attachmentId: command.attachmentId,
              nowIso,
            }),
    });
  },
);

/** Transcribes again whatever failed in the resumed message or the earlier parts it waits for. */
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
  const source = unsentManualContinuationSource({ manualContinuationOfRunId }, projection);
  if (source === undefined) return;
  const earlierRuns = yield* loadRecentUnansweredRuns({
    threadId: input.threadId,
    beforeOrdinal: source.ordinal,
    runs: projection.runs,
    projectionStore: input.projectionStore,
  }).pipe(Effect.mapError(input.onProjectionError));
  const runIds = [source.id, ...earlierRuns.map((run) => run.id)];
  const { messages } = yield* input.projectionStore
    .getThreadRecords(input.threadId, ["messages"], {
      messageRunIds: runIds,
      messageRoles: ["user"],
    })
    .pipe(Effect.mapError(input.onProjectionError));
  const messageIds = Array.from(
    new Set([
      ...messages.flatMap(precedingVoiceMessageIds),
      ...messages.map((message) => message.id),
      source.userMessageId,
    ]),
  );
  yield* updateVoiceTranscripts({
    ...rest,
    messageIds,
    update: (voiceTranscripts, nowIso) => retryVoiceTranscripts({ voiceTranscripts, nowIso }),
  });
});
