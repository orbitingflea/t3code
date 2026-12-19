import {
  isSilentTriggerMessageId,
  VOICE_TRANSCRIPTION_FAILED_MARKER,
  VOICE_TRANSCRIPTION_PENDING_MARKER,
  type ChatAttachment,
  type MessageId,
  type OrchestrationMessageContext,
  type OrchestrationV2TurnItem,
  type VoiceTranscriptEntry,
} from "@t3tools/contracts";
import {
  collectComposerContextReferences,
  replaceComposerContextReferences,
  stripAttachmentOnlyBootstrapPrompt,
} from "@t3tools/shared/composerContextReferences";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import * as DateTime from "effect/DateTime";

export function contextIdByAttachmentId(
  context: OrchestrationMessageContext | undefined,
): Map<string, string> {
  const byAttachmentId = new Map<string, string>();
  for (const candidate of context?.records ?? []) {
    if (
      candidate.kind === "file" &&
      "attachmentId" in candidate &&
      typeof candidate.attachmentId === "string" &&
      typeof candidate.contextId === "string" &&
      !byAttachmentId.has(candidate.attachmentId)
    ) {
      byAttachmentId.set(candidate.attachmentId, candidate.contextId);
    }
  }
  return byAttachmentId;
}

export function voiceTranscriptFieldsOf(source: {
  readonly voiceTranscripts?: ReadonlyArray<VoiceTranscriptEntry> | undefined;
}): { readonly voiceTranscripts?: ReadonlyArray<VoiceTranscriptEntry> } {
  return source.voiceTranscripts !== undefined ? { voiceTranscripts: source.voiceTranscripts } : {};
}

export function initialVoiceTranscriptsFields(input: {
  readonly messageId: MessageId;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly now: DateTime.Utc;
  readonly existing?: ReadonlyArray<VoiceTranscriptEntry> | undefined;
}): { readonly voiceTranscripts?: ReadonlyArray<VoiceTranscriptEntry> } {
  if (input.existing !== undefined) return { voiceTranscripts: input.existing };
  if (isSilentTriggerMessageId(input.messageId)) return {};
  const voiceAttachments = input.attachments.filter(
    (attachment): attachment is Extract<ChatAttachment, { readonly type: "file" }> =>
      attachment.type === "file" && voiceMessageDuration(attachment) !== null,
  );
  if (voiceAttachments.length === 0) return {};
  const contextIds = contextIdByAttachmentId(input.context);
  const updatedAt = DateTime.formatIso(input.now);
  return {
    voiceTranscripts: voiceAttachments.map((attachment) => {
      const contextId = contextIds.get(attachment.id);
      return {
        attachmentId: attachment.id,
        fileName: attachment.name,
        status: "pending" as const,
        ...(contextId === undefined ? {} : { contextId }),
        updatedAt,
      };
    }),
  };
}

export function applyVoiceTranscriptToMessageText(input: {
  readonly text: string;
  readonly entry: VoiceTranscriptEntry;
  readonly transcript: string;
}): string {
  const transcript = input.transcript.trim();
  if (transcript.length === 0) return input.text;

  if (input.entry.contextId !== undefined) {
    const references = collectComposerContextReferences(input.text);
    const hasInlineRef = references.some(
      (occurrence) => occurrence.kind === "file" && occurrence.contextId === input.entry.contextId,
    );
    if (hasInlineRef) {
      return replaceComposerContextReferences(input.text, (occurrence) =>
        occurrence.kind === "file" && occurrence.contextId === input.entry.contextId
          ? transcript
          : occurrence.source,
      );
    }
  }

  const stripped = stripAttachmentOnlyBootstrapPrompt(input.text).trim();
  return stripped.length === 0 ? transcript : `${stripped}\n\n${transcript}`;
}

function voiceStatusMarker(status: VoiceTranscriptEntry["status"]): string | null {
  switch (status) {
    case "pending":
      return VOICE_TRANSCRIPTION_PENDING_MARKER;
    case "failed":
      return VOICE_TRANSCRIPTION_FAILED_MARKER;
    case "completed":
      return null;
  }
}

export function formatUserMessageTextWithVoiceTranscripts(input: {
  readonly text: string;
  readonly voiceTranscripts?: ReadonlyArray<VoiceTranscriptEntry> | undefined;
}): string {
  const entries = input.voiceTranscripts;
  if (entries === undefined || entries.length === 0) return input.text;

  const byContextId = new Map<string, VoiceTranscriptEntry>();
  for (const entry of entries) {
    if (entry.contextId !== undefined) {
      byContextId.set(entry.contextId, entry);
    }
  }

  const matchedAttachmentIds = new Set<string>();
  let result = replaceComposerContextReferences(input.text, (occurrence) => {
    if (occurrence.kind !== "file") return occurrence.source;
    const entry = byContextId.get(occurrence.contextId);
    if (entry === undefined) return occurrence.source;
    matchedAttachmentIds.add(entry.attachmentId);
    if (entry.status === "completed" && entry.text !== undefined && entry.text.trim().length > 0) {
      return entry.text.trim();
    }
    return voiceStatusMarker(entry.status) ?? occurrence.source;
  });

  const extraMarkers: Array<string> = [];
  for (const entry of entries) {
    if (matchedAttachmentIds.has(entry.attachmentId)) continue;
    const marker = voiceStatusMarker(entry.status);
    if (marker !== null) {
      extraMarkers.push(marker);
    }
  }

  if (extraMarkers.length > 0) {
    const stripped = stripAttachmentOnlyBootstrapPrompt(result).trim();
    result =
      stripped.length === 0 ? extraMarkers.join("\n") : `${stripped}\n\n${extraMarkers.join("\n")}`;
  }
  return result;
}

export function formatTurnItemUserMessageText(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>,
  expandCitations: (text: string) => string,
): string {
  return expandCitations(
    formatUserMessageTextWithVoiceTranscripts({
      text: item.text,
      voiceTranscripts: item.voiceTranscripts,
    }),
  );
}
