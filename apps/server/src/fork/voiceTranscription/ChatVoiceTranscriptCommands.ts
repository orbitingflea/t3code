import type {
  NodeId,
  OrchestrationV2ConversationMessage,
  OrchestrationV2InternalCommand,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import {
  applyVoiceTranscriptOutcome,
  hasVoiceTranscripts,
  retryVoiceTranscripts,
} from "@t3tools/shared/fork/voiceTranscription";
import { unsentManualContinuationSource } from "@t3tools/shared/orchestrationV2ManualContinuation";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";

type VoiceTranscriptCommand = Extract<
  OrchestrationV2InternalCommand,
  { readonly type: "thread.voice-transcript.apply" | "thread.voice-transcript.retry" }
>;

type EmitEvent<EEmit> = (
  event:
    | {
        readonly type: "message.updated";
        readonly threadId: ThreadId;
        readonly runId?: RunId;
        readonly nodeId?: NodeId;
        readonly providerInstanceId?: ProviderInstanceId;
        readonly occurredAt: DateTime.Utc;
        readonly payload: OrchestrationV2ConversationMessage;
      }
    | {
        readonly type: "turn-item.updated";
        readonly threadId: ThreadId;
        readonly runId?: RunId;
        readonly nodeId?: NodeId;
        readonly providerInstanceId?: ProviderInstanceId;
        readonly occurredAt: DateTime.Utc;
        readonly payload: OrchestrationV2TurnItem;
      },
) => Effect.Effect<unknown, EEmit>;

export const dispatchChatVoiceTranscriptCommand = Effect.fn("ChatVoiceTranscriptCommands.dispatch")(
  function* <EEmit, EProj>(input: {
    readonly command: VoiceTranscriptCommand;
    readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
    readonly emit: EmitEvent<EEmit>;
    readonly onProjectionError: (cause: unknown) => EProj;
  }) {
    const { command, projectionStore, emit, onProjectionError } = input;
    const projection = yield* projectionStore
      .getThreadRecords(command.threadId, ["messages", "turnItems"], {
        messageIds: [command.messageId],
        turnItemTypes: ["user_message"],
      })
      .pipe(Effect.mapError(onProjectionError));

    const message = projection.messages.find(
      (candidate) => candidate.id === command.messageId && candidate.role === "user",
    );
    if (message === undefined || !hasVoiceTranscripts(message.voiceTranscripts)) {
      return;
    }

    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);

    const updated =
      command.type === "thread.voice-transcript.apply"
        ? applyVoiceTranscriptOutcome({
            voiceTranscripts: message.voiceTranscripts,
            attachmentId: command.attachmentId,
            outcome: command.outcome,
            nowIso,
          })
        : retryVoiceTranscripts({
            voiceTranscripts: message.voiceTranscripts,
            attachmentId: command.attachmentId,
            nowIso,
          });

    if (updated === null) {
      return;
    }

    yield* emit({
      type: "message.updated",
      threadId: command.threadId,
      ...(message.runId === null ? {} : { runId: message.runId }),
      ...(message.nodeId === null ? {} : { nodeId: message.nodeId }),
      occurredAt: now,
      payload: {
        ...message,
        voiceTranscripts: updated,
      },
    });

    const userTurnItem = projection.turnItems.find(
      (
        candidate,
      ): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> =>
        candidate.type === "user_message" && candidate.messageId === message.id,
    );
    if (userTurnItem !== undefined) {
      yield* emit({
        type: "turn-item.updated",
        threadId: command.threadId,
        ...(userTurnItem.runId === null ? {} : { runId: userTurnItem.runId }),
        ...(userTurnItem.nodeId === null ? {} : { nodeId: userTurnItem.nodeId }),
        occurredAt: now,
        payload: {
          ...userTurnItem,
          voiceTranscripts: updated,
        },
      });
    }
  },
);

export const retryVoiceFailedManualContinuation = Effect.fn(
  "ChatVoiceTranscriptCommands.retryVoiceFailedManualContinuation",
)(function* <EEmit>(input: {
  readonly threadId: ThreadId;
  readonly manualContinuationOfRunId: RunId;
  readonly projection: Pick<
    OrchestrationV2ThreadProjection,
    "runs" | "attempts" | "providerTurns" | "messages" | "turnItems"
  >;
  readonly now: DateTime.Utc;
  readonly emit: EmitEvent<EEmit>;
}) {
  const source = unsentManualContinuationSource(
    { manualContinuationOfRunId: input.manualContinuationOfRunId },
    input.projection,
  );
  if (source === undefined) return;
  const message = input.projection.messages.find(
    (candidate) => candidate.id === source.userMessageId && candidate.role === "user",
  );
  if (message === undefined || !hasVoiceTranscripts(message.voiceTranscripts)) return;
  const updated = retryVoiceTranscripts({
    voiceTranscripts: message.voiceTranscripts,
    nowIso: DateTime.formatIso(input.now),
  });
  if (updated === null) return;

  yield* input.emit({
    type: "message.updated",
    threadId: input.threadId,
    ...(message.runId === null ? {} : { runId: message.runId }),
    ...(message.nodeId === null ? {} : { nodeId: message.nodeId }),
    occurredAt: input.now,
    payload: {
      ...message,
      voiceTranscripts: updated,
    },
  });

  const userTurnItem = input.projection.turnItems.find(
    (candidate): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> =>
      candidate.type === "user_message" && candidate.messageId === message.id,
  );
  if (userTurnItem !== undefined) {
    yield* input.emit({
      type: "turn-item.updated",
      threadId: input.threadId,
      ...(userTurnItem.runId === null ? {} : { runId: userTurnItem.runId }),
      ...(userTurnItem.nodeId === null ? {} : { nodeId: userTurnItem.nodeId }),
      occurredAt: input.now,
      payload: {
        ...userTurnItem,
        voiceTranscripts: updated,
      },
    });
  }
});
