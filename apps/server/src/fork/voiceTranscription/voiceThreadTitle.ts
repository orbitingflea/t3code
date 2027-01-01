import { CommandId, type MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { isVoiceFastThreadId } from "@t3tools/contracts/fork/voiceDuplex";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import { isAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import {
  chatVoiceAttachments,
  completedVoiceMessageText,
  hasPendingVoiceTranscripts,
  hasVoiceTranscripts,
  parseTreeChatVoiceNodeId,
} from "@t3tools/shared/fork/voiceTranscription";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";

function hasCompletedTranscript(
  message: Pick<OrchestrationV2ConversationMessage, "voiceTranscripts">,
  attachmentId: string,
): boolean {
  const entry = message.voiceTranscripts?.[attachmentId];
  return entry?.status === "completed" && (entry.transcript?.trim().length ?? 0) > 0;
}

/** Whether every voice recording on the message already has a completed transcript. */
export function hasTranscribedOpeningVoiceMessage(
  message: Pick<OrchestrationV2ConversationMessage, "attachments" | "context" | "voiceTranscripts">,
): boolean {
  const voiceAttachments = chatVoiceAttachments(message);
  return (
    voiceAttachments.length > 0 &&
    voiceAttachments.every((attachment) => hasCompletedTranscript(message, attachment.id))
  );
}

/** Substitutes completed voice transcripts into title text and drops audio attachments that should not reach the title model. */
export function resolveMessageForThreadTitle<
  T extends Pick<
    OrchestrationV2ConversationMessage,
    "text" | "attachments" | "context" | "voiceTranscripts"
  >,
>(message: T, mode: "initial" | "conversation"): T {
  const baseText = isAttachmentOnlyBootstrapPrompt(message.text) ? "" : message.text;
  const voiceAttachments = chatVoiceAttachments(message);
  if (!hasVoiceTranscripts(message.voiceTranscripts) && voiceAttachments.length === 0) {
    return baseText === message.text ? message : { ...message, text: baseText };
  }
  const rawText = hasVoiceTranscripts(message.voiceTranscripts)
    ? completedVoiceMessageText({
        text: baseText,
        attachments: message.attachments,
        context: message.context,
        voiceTranscripts: message.voiceTranscripts,
      })
    : baseText;
  const text = mode === "initial" ? rawText.trim() : rawText;
  const stripIds = new Set(
    mode === "initial"
      ? voiceAttachments.map((attachment) => attachment.id)
      : voiceAttachments
          .filter((attachment) => hasCompletedTranscript(message, attachment.id))
          .map((attachment) => attachment.id),
  );
  const attachments =
    stripIds.size === 0
      ? message.attachments
      : message.attachments.filter((attachment) => !stripIds.has(attachment.id));
  return {
    ...message,
    text,
    attachments,
  };
}

export const voiceInitialTitleCommandId = (messageId: MessageId): CommandId =>
  CommandId.make(`command:voice-initial-title:${messageId}`);

/** Enqueues the deferred initial title once the opening voice message has no pending transcripts left. */
export const maybeEnqueueDeferredVoiceInitialTitle = Effect.fn(
  "voiceThreadTitle.maybeEnqueueDeferredVoiceInitialTitle",
)(function* <EEmit, EProj>(input: {
  readonly threadId: ThreadId;
  readonly message: OrchestrationV2ConversationMessage;
  readonly isMaintenanceMessage: (message: OrchestrationV2ConversationMessage) => boolean;
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly effectOutbox: EffectOutbox.EffectOutboxV2["Service"];
  readonly emitMetadataUpdated: (
    thread: OrchestrationV2AppThread,
    occurredAt: DateTime.Utc,
  ) => Effect.Effect<unknown, EEmit>;
  readonly enqueueInitialTitle: (commandId: CommandId, messageId: MessageId) => Effect.Effect<void>;
  readonly onProjectionError: (cause: unknown) => EProj;
}) {
  const { threadId, message } = input;
  if (
    message.role !== "user" ||
    isVoiceFastThreadId(threadId) ||
    parseTreeChatVoiceNodeId(message.id) !== null ||
    hasPendingVoiceTranscripts(message.voiceTranscripts)
  ) {
    return;
  }

  const { thread, messages } = yield* input.projectionStore
    .getThreadRecords(threadId, ["messages"], { messageRoles: ["user"] })
    .pipe(Effect.mapError(input.onProjectionError));
  if (
    thread.deletedAt !== null ||
    thread.titleRenamed !== false ||
    thread.titleRegeneration != null ||
    thread.lastTitleRegeneration != null
  ) {
    return;
  }

  const opening = messages
    .map((candidate) => (candidate.id === message.id ? message : candidate))
    .find((candidate) => !input.isMaintenanceMessage(candidate));
  if (opening?.id !== message.id) return;

  const resolved = resolveMessageForThreadTitle(message, "initial");
  if (
    resolved.text.length === 0 &&
    resolved.attachments.length === 0 &&
    thread.forkedFrom === null
  ) {
    return;
  }

  const titleCommandId = voiceInitialTitleCommandId(message.id);
  const existing = yield* input.effectOutbox
    .get(`effect:${titleCommandId}:thread-title.generate`)
    .pipe(Effect.mapError(input.onProjectionError));
  if (Option.isSome(existing)) return;

  const now = yield* DateTime.now;
  yield* input.emitMetadataUpdated(
    {
      ...thread,
      titleRegeneration: { requestId: titleCommandId, startedAt: now },
      updatedAt: now,
    },
    now,
  );
  yield* input.enqueueInitialTitle(titleCommandId, message.id);
});
