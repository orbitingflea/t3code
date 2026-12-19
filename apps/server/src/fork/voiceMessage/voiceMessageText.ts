import {
  isSilentTriggerMessageId,
  VOICE_TRANSCRIPTION_FAILED_MARKER,
  VOICE_TRANSCRIPTION_PENDING_MARKER,
  type ChatAttachment,
  type MessageId,
  type OrchestrationMessageContext,
  type VoiceTranscriptEntry,
} from "@t3tools/contracts";
import {
  collectComposerContextReferences,
  stripAttachmentOnlyBootstrapPrompt,
} from "@t3tools/shared/composerContextReferences";
import { voiceContextRecordsByAttachmentId } from "@t3tools/shared/fork/voiceMessageSpans";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import * as DateTime from "effect/DateTime";

const PENDING_MARKER_CP_LEN = Array.from(VOICE_TRANSCRIPTION_PENDING_MARKER).length;

export interface PreparedUserMessageVoiceState {
  readonly text: string;
  readonly voiceTranscripts?: ReadonlyArray<VoiceTranscriptEntry> | undefined;
}

/**
 * Resolves voice attachment slots once at message creation and writes pending markers
 * directly into projection `text`, pinning each slot's Unicode code-point `[start, end)` span.
 */
export function prepareUserMessageVoiceState(input: {
  readonly messageId: MessageId;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly now: DateTime.Utc;
}): PreparedUserMessageVoiceState {
  if (isSilentTriggerMessageId(input.messageId)) {
    return { text: input.text };
  }
  const voiceAttachments = input.attachments.filter(
    (attachment): attachment is Extract<ChatAttachment, { readonly type: "file" }> =>
      attachment.type === "file" && voiceMessageDuration(attachment) !== null,
  );
  if (voiceAttachments.length === 0) {
    return { text: input.text };
  }

  const contextRecords = voiceContextRecordsByAttachmentId(input.context);
  const inlineRefs = collectComposerContextReferences(input.text).filter(
    (occurrence) => occurrence.kind === "file",
  );
  const firstRefByContextId = new Map<string, (typeof inlineRefs)[number]>();
  for (const occurrence of inlineRefs) {
    if (!firstRefByContextId.has(occurrence.contextId)) {
      firstRefByContextId.set(occurrence.contextId, occurrence);
    }
  }

  const updatedAt = DateTime.formatIso(input.now);
  const inlineMatches: Array<{
    readonly attachment: Extract<ChatAttachment, { readonly type: "file" }>;
    readonly utf16Start: number;
    readonly utf16End: number;
  }> = [];
  const detachedAttachments: Array<Extract<ChatAttachment, { readonly type: "file" }>> = [];

  for (const attachment of voiceAttachments) {
    const contextId = contextRecords.get(attachment.id)?.contextId;
    const matchedRef = contextId === undefined ? undefined : firstRefByContextId.get(contextId);
    if (matchedRef !== undefined) {
      inlineMatches.push({
        attachment,
        utf16Start: matchedRef.start,
        utf16End: matchedRef.end,
      });
    } else {
      detachedAttachments.push(attachment);
    }
  }

  inlineMatches.sort((left, right) => left.utf16Start - right.utf16Start);

  const entries: Array<VoiceTranscriptEntry> = [];
  let outputText = "";
  let cpCursor = 0;

  if (inlineMatches.length > 0) {
    let utf16Cursor = 0;
    for (const match of inlineMatches) {
      if (match.utf16Start < utf16Cursor) continue;
      const prefix = input.text.slice(utf16Cursor, match.utf16Start);
      outputText += prefix;
      cpCursor += Array.from(prefix).length;

      const start = cpCursor;
      outputText += VOICE_TRANSCRIPTION_PENDING_MARKER;
      cpCursor += PENDING_MARKER_CP_LEN;

      entries.push({
        attachmentId: match.attachment.id,
        fileName: match.attachment.name,
        status: "pending",
        start,
        end: cpCursor,
        updatedAt,
      });
      utf16Cursor = match.utf16End;
    }
    const tail = input.text.slice(utf16Cursor);
    outputText += tail;
    cpCursor += Array.from(tail).length;
  } else {
    const stripped = stripAttachmentOnlyBootstrapPrompt(input.text);
    outputText = stripped.trim().length === 0 ? "" : stripped;
    cpCursor = Array.from(outputText).length;
  }

  if (detachedAttachments.length > 0) {
    if (outputText.length > 0 && !outputText.endsWith("\n\n")) {
      const sep = outputText.endsWith("\n") ? "\n" : "\n\n";
      outputText += sep;
      cpCursor += sep.length;
    }
    for (let index = 0; index < detachedAttachments.length; index += 1) {
      const attachment = detachedAttachments[index]!;
      if (index > 0) {
        outputText += "\n";
        cpCursor += 1;
      }
      const start = cpCursor;
      outputText += VOICE_TRANSCRIPTION_PENDING_MARKER;
      cpCursor += PENDING_MARKER_CP_LEN;
      entries.push({
        attachmentId: attachment.id,
        fileName: attachment.name,
        status: "pending",
        start,
        end: cpCursor,
        updatedAt,
      });
    }
  }

  return {
    text: outputText,
    voiceTranscripts: entries,
  };
}

/**
 * Re-prepares voice slots when a queued user message is edited. Already-completed voice
 * attachments whose inline reference was replaced by editable transcript text are skipped
 * so saving edited text does not re-append a pending marker.
 */
export function prepareQueuedEditVoiceState(input: {
  readonly messageId: MessageId;
  readonly previousVoiceTranscripts?: ReadonlyArray<VoiceTranscriptEntry> | undefined;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly now: DateTime.Utc;
}): PreparedUserMessageVoiceState {
  const completedIds = new Set(
    (input.previousVoiceTranscripts ?? [])
      .filter((entry) => entry.status === "completed")
      .map((entry) => entry.attachmentId),
  );
  if (completedIds.size === 0) {
    return prepareUserMessageVoiceState(input);
  }
  const contextRecords = voiceContextRecordsByAttachmentId(input.context);
  const inlineContextIds = new Set(
    collectComposerContextReferences(input.text)
      .filter((occurrence) => occurrence.kind === "file")
      .map((occurrence) => occurrence.contextId),
  );
  const candidateAttachments = input.attachments.filter((attachment) => {
    if (!completedIds.has(attachment.id)) return true;
    const contextId = contextRecords.get(attachment.id)?.contextId;
    return contextId !== undefined && inlineContextIds.has(contextId);
  });
  return prepareUserMessageVoiceState({
    ...input,
    attachments: candidateAttachments,
  });
}

export type VoiceSlotUpdateResult =
  | {
      readonly ok: true;
      readonly text: string;
      readonly voiceTranscripts: ReadonlyArray<VoiceTranscriptEntry>;
    }
  | { readonly ok: false; readonly reason: string };

export function applyVoiceTranscriptSlotUpdate(input: {
  readonly text: string;
  readonly entries: ReadonlyArray<VoiceTranscriptEntry>;
  readonly attachmentId: string;
  readonly status: VoiceTranscriptEntry["status"];
  readonly transcript?: string | undefined;
  readonly error?: string | undefined;
  readonly now: DateTime.Utc;
}): VoiceSlotUpdateResult {
  const targetIndex = input.entries.findIndex((entry) => entry.attachmentId === input.attachmentId);
  if (targetIndex < 0) {
    return { ok: false, reason: `Voice attachment ${input.attachmentId} was not found.` };
  }
  const target = input.entries[targetIndex]!;
  if (target.status === "completed") {
    return { ok: false, reason: "Completed voice transcript is immutable." };
  }

  const trimmedTranscript = input.transcript?.trim();
  if (input.status === "completed" && (!trimmedTranscript || trimmedTranscript.length === 0)) {
    return { ok: false, reason: "Completed voice transcript text cannot be empty." };
  }

  const codePoints = Array.from(input.text);
  if (target.start > target.end || target.end > codePoints.length) {
    return { ok: false, reason: "Voice transcript span is out of bounds." };
  }

  const replacementText =
    input.status === "completed"
      ? trimmedTranscript!
      : input.status === "failed"
        ? VOICE_TRANSCRIPTION_FAILED_MARKER
        : VOICE_TRANSCRIPTION_PENDING_MARKER;
  const replacementPoints = Array.from(replacementText);
  const nextText = [
    ...codePoints.slice(0, target.start),
    ...replacementPoints,
    ...codePoints.slice(target.end),
  ].join("");
  const delta = replacementPoints.length - (target.end - target.start);
  const nextEnd = target.start + replacementPoints.length;

  const updatedAt = DateTime.formatIso(input.now);
  const trimmedError = input.error?.trim();

  const nextEntries = input.entries.map((entry, index): VoiceTranscriptEntry => {
    if (index === targetIndex) {
      return {
        attachmentId: entry.attachmentId,
        fileName: entry.fileName,
        status: input.status,
        start: entry.start,
        end: nextEnd,
        ...(input.status === "failed" && trimmedError !== undefined && trimmedError.length > 0
          ? { error: trimmedError }
          : {}),
        updatedAt,
      };
    }
    if (index > targetIndex && delta !== 0) {
      return {
        ...entry,
        start: entry.start + delta,
        end: entry.end + delta,
      };
    }
    return entry;
  });

  return {
    ok: true,
    text: nextText,
    voiceTranscripts: nextEntries,
  };
}
