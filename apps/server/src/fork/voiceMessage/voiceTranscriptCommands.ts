import {
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2TurnItem,
  type NodeId,
  type ProviderInstanceId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { applyVoiceTranscriptSlotUpdate } from "./voiceMessageText.ts";

export type VoiceTranscriptCommand = Extract<
  OrchestrationV2InternalCommand,
  { readonly type: "voice.transcript.update" }
>;

type VoiceTranscriptPlannedEvent =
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
    };

type VoiceTranscriptPlanResult =
  | { readonly ok: true; readonly events: ReadonlyArray<VoiceTranscriptPlannedEvent> }
  | { readonly ok: false; readonly reason: string };

export function planVoiceTranscriptUpdate(input: {
  readonly command: VoiceTranscriptCommand;
  readonly thread: OrchestrationV2AppThread;
  readonly existingMessage: OrchestrationV2ConversationMessage | undefined;
  readonly existingTurnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly now: DateTime.Utc;
}): VoiceTranscriptPlanResult {
  const { command, thread, existingMessage, now } = input;
  if (thread.deletedAt !== null) {
    return { ok: false, reason: `Thread ${command.threadId} is deleted.` };
  }
  if (
    existingMessage === undefined ||
    existingMessage.threadId !== command.threadId ||
    existingMessage.role !== "user"
  ) {
    return { ok: false, reason: `User message ${command.messageId} was not found.` };
  }

  const updated = applyVoiceTranscriptSlotUpdate({
    text: existingMessage.text,
    entries: existingMessage.voiceTranscripts ?? [],
    attachmentId: command.attachmentId,
    status: command.status,
    transcript: command.text,
    error: command.error,
    now,
  });
  if (!updated.ok) {
    return updated;
  }

  const updatedMessage: OrchestrationV2ConversationMessage = {
    ...existingMessage,
    text: updated.text,
    voiceTranscripts: updated.voiceTranscripts,
    updatedAt: now,
  };

  const events: Array<VoiceTranscriptPlannedEvent> = [
    {
      type: "message.updated",
      threadId: command.threadId,
      ...(existingMessage.runId !== null ? { runId: existingMessage.runId } : {}),
      ...(existingMessage.nodeId !== null ? { nodeId: existingMessage.nodeId } : {}),
      providerInstanceId: thread.providerInstanceId,
      occurredAt: now,
      payload: updatedMessage,
    },
  ];

  for (const item of input.existingTurnItems) {
    if (item.type !== "user_message" || item.messageId !== command.messageId) continue;
    const updatedItem: OrchestrationV2TurnItem = {
      ...item,
      text: updated.text,
      voiceTranscripts: updated.voiceTranscripts,
      updatedAt: now,
    };
    events.push({
      type: "turn-item.updated",
      threadId: command.threadId,
      ...(item.runId !== null ? { runId: item.runId } : {}),
      ...(item.nodeId !== null ? { nodeId: item.nodeId } : {}),
      providerInstanceId: thread.providerInstanceId,
      occurredAt: now,
      payload: updatedItem,
    });
  }

  return { ok: true, events };
}

export const dispatchVoiceTranscriptUpdate = Effect.fn(
  "VoiceTranscriptCommands.dispatchVoiceTranscriptUpdate",
)(function* <EProjection, EReject, EEmit>(input: {
  readonly command: VoiceTranscriptCommand;
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly emit: (event: VoiceTranscriptPlannedEvent) => Effect.Effect<void, EEmit>;
  readonly onProjectionError: (cause: ProjectionStore.ProjectionStoreV2Error) => EProjection;
  readonly onRejected: (cause: string) => EReject;
}) {
  const { command, projectionStore } = input;
  const projection = yield* projectionStore
    .getThreadRecords(command.threadId, ["messages", "turnItems"], {
      messageIds: [command.messageId],
      turnItemTypes: ["user_message"],
    })
    .pipe(Effect.mapError(input.onProjectionError));

  const existingMessage = projection.messages.find((message) => message.id === command.messageId);
  const now = yield* DateTime.now;
  const planned = planVoiceTranscriptUpdate({
    command,
    thread: projection.thread,
    existingMessage,
    existingTurnItems: projection.turnItems,
    now,
  });
  if (!planned.ok) {
    return yield* Effect.fail(input.onRejected(planned.reason));
  }
  for (const event of planned.events) {
    yield* input.emit(event);
  }
});
