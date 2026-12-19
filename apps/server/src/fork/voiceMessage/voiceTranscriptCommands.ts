import {
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2TurnItem,
  type NodeId,
  type ProviderInstanceId,
  type RunId,
  type ThreadId,
  type VoiceTranscriptEntry,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { applyVoiceTranscriptToMessageText, contextIdByAttachmentId } from "./voiceMessageText.ts";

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
  const attachment = existingMessage.attachments.find(
    (candidate): candidate is Extract<typeof candidate, { readonly type: "file" }> =>
      candidate.type === "file" && candidate.id === command.attachmentId,
  );
  if (attachment === undefined) {
    return {
      ok: false,
      reason: `Voice attachment ${command.attachmentId} was not found on message ${command.messageId}.`,
    };
  }
  const trimmedTranscript = command.text?.trim();
  if (command.status === "completed" && (!trimmedTranscript || trimmedTranscript.length === 0)) {
    return { ok: false, reason: "Completed voice transcript text cannot be empty." };
  }

  const updatedAtIso = DateTime.formatIso(now);
  const existingEntries = existingMessage.voiceTranscripts ?? [];
  const existingIndex = existingEntries.findIndex(
    (entry) => entry.attachmentId === command.attachmentId,
  );
  const priorContextId = contextIdByAttachmentId(existingMessage.context).get(attachment.id);
  const priorEntry: VoiceTranscriptEntry = existingEntries[existingIndex] ?? {
    attachmentId: attachment.id,
    fileName: attachment.name,
    status: "pending",
    ...(priorContextId === undefined ? {} : { contextId: priorContextId }),
    updatedAt: updatedAtIso,
  };

  const nextEntry: VoiceTranscriptEntry = {
    attachmentId: priorEntry.attachmentId,
    fileName: priorEntry.fileName,
    ...(priorEntry.contextId === undefined ? {} : { contextId: priorEntry.contextId }),
    status: command.status,
    ...(command.status === "completed" && trimmedTranscript !== undefined
      ? { text: trimmedTranscript }
      : priorEntry.text !== undefined && command.status !== "pending"
        ? { text: priorEntry.text }
        : {}),
    ...(command.status === "failed" &&
    command.error !== undefined &&
    command.error.trim().length > 0
      ? { error: command.error.trim() }
      : {}),
    updatedAt: updatedAtIso,
  };

  const nextEntries: Array<VoiceTranscriptEntry> =
    existingIndex >= 0
      ? existingEntries.map((entry, idx) => (idx === existingIndex ? nextEntry : entry))
      : [...existingEntries, nextEntry];

  const nextText =
    command.status === "completed" && trimmedTranscript !== undefined
      ? applyVoiceTranscriptToMessageText({
          text: existingMessage.text,
          entry: priorEntry,
          transcript: trimmedTranscript,
        })
      : existingMessage.text;

  const updatedMessage: OrchestrationV2ConversationMessage = {
    ...existingMessage,
    text: nextText,
    voiceTranscripts: nextEntries,
    updatedAt: now,
  };

  const events: Array<VoiceTranscriptPlannedEvent> = [
    {
      type: "message.updated",
      threadId: command.threadId,
      ...(existingMessage.runId === null ? {} : { runId: existingMessage.runId }),
      ...(existingMessage.nodeId === null ? {} : { nodeId: existingMessage.nodeId }),
      providerInstanceId: thread.providerInstanceId,
      occurredAt: now,
      payload: updatedMessage,
    },
  ];

  for (const candidate of input.existingTurnItems) {
    if (
      candidate.type !== "user_message" ||
      candidate.threadId !== command.threadId ||
      candidate.messageId !== command.messageId
    ) {
      continue;
    }
    const nextItemText =
      command.status === "completed" && trimmedTranscript !== undefined
        ? applyVoiceTranscriptToMessageText({
            text: candidate.text,
            entry: priorEntry,
            transcript: trimmedTranscript,
          })
        : candidate.text;
    const updatedTurnItem: Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> = {
      ...candidate,
      text: nextItemText,
      voiceTranscripts: nextEntries,
      updatedAt: now,
    };
    events.push({
      type: "turn-item.updated",
      threadId: command.threadId,
      ...(candidate.runId === null ? {} : { runId: candidate.runId }),
      ...(candidate.nodeId === null ? {} : { nodeId: candidate.nodeId }),
      providerInstanceId: thread.providerInstanceId,
      occurredAt: now,
      payload: updatedTurnItem,
    });
  }

  return { ok: true, events };
}

export const dispatchVoiceTranscriptUpdate = Effect.fn("orchestrationV2.dispatch.voiceTranscript")(
  function* <EProjection, ERejected, EEmit>(input: {
    readonly command: VoiceTranscriptCommand;
    readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
    readonly emit: (event: VoiceTranscriptPlannedEvent) => Effect.Effect<unknown, EEmit>;
    readonly onProjectionError: (cause: unknown) => EProjection;
    readonly onRejected: (cause: string) => ERejected;
  }) {
    const now = yield* DateTime.now;
    const projection = yield* input.projectionStore
      .getThreadRecords(input.command.threadId, ["messages", "turnItems"], {
        messageIds: [input.command.messageId],
        turnItemTypes: ["user_message"],
      })
      .pipe(Effect.mapError(input.onProjectionError));
    const existingMessage = projection.messages.find(
      (candidate) => candidate.id === input.command.messageId,
    );
    const planned = planVoiceTranscriptUpdate({
      command: input.command,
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
  },
);
