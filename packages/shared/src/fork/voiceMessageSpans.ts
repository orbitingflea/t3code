import type {
  ChatAttachment,
  ComposerContextId,
  OrchestrationMessageContext,
  VoiceTranscriptEntry,
} from "@t3tools/contracts";

import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  formatComposerContextReference,
} from "../composerContextReferences.ts";

export interface VoiceFileContextRecord {
  readonly contextId: ComposerContextId;
  readonly label: string;
}

export function voiceContextRecordsByAttachmentId(
  context: OrchestrationMessageContext | undefined,
): Map<string, VoiceFileContextRecord> {
  const byAttachmentId = new Map<string, VoiceFileContextRecord>();
  for (const candidate of context?.records ?? []) {
    if (
      candidate.kind === "file" &&
      "attachmentId" in candidate &&
      typeof candidate.attachmentId === "string" &&
      !byAttachmentId.has(candidate.attachmentId)
    ) {
      byAttachmentId.set(candidate.attachmentId, {
        contextId: candidate.contextId,
        label: candidate.label,
      });
    }
  }
  return byAttachmentId;
}

function rewriteVoiceSpans(
  text: string,
  voiceTranscripts: ReadonlyArray<VoiceTranscriptEntry> | undefined,
  replacementFor: (entry: VoiceTranscriptEntry) => string | undefined,
): string {
  if (!voiceTranscripts || voiceTranscripts.length === 0) return text;
  const codePoints = Array.from(text);
  let out = "";
  let cursor = 0;

  for (const entry of voiceTranscripts) {
    const start = Math.max(cursor, Math.min(entry.start, codePoints.length));
    const end = Math.max(start, Math.min(entry.end, codePoints.length));
    const replacement = replacementFor(entry);
    if (replacement === undefined) {
      out += codePoints.slice(cursor, end).join("");
      cursor = end;
      continue;
    }
    const gap = codePoints.slice(cursor, start).join("");
    if (replacement.length > 0) {
      out += gap + replacement;
      cursor = end;
      continue;
    }
    out += gap;
    cursor = end;
    if (codePoints[cursor] === "\n") {
      cursor += 1;
    } else if (out.endsWith(" ") && codePoints[cursor] === " ") {
      cursor += 1;
    } else if (cursor === codePoints.length) {
      out = out.replace(/\n+$/, "");
    }
  }
  if (cursor < codePoints.length) {
    out += codePoints.slice(cursor).join("");
  }
  return out.trim().length === 0 ? "" : out;
}

/**
 * Strips pending/failed voice placeholder spans from projection `text` for live chat UI
 * rendering, while keeping typed text and completed transcripts intact.
 */
export function stripPendingVoiceSpans(
  text: string,
  voiceTranscripts: ReadonlyArray<VoiceTranscriptEntry> | undefined,
): string {
  return rewriteVoiceSpans(text, voiceTranscripts, (entry) =>
    entry.status === "completed" ? undefined : "",
  );
}

/** Strips all voice spans (pending, failed, and completed) to recover typed prose only. */
export function stripVoiceTranscriptSpans(
  text: string,
  voiceTranscripts: ReadonlyArray<VoiceTranscriptEntry> | undefined,
): string {
  return rewriteVoiceSpans(text, voiceTranscripts, () => "");
}

function voiceContextTokenReplacement(
  recordByAttachmentId: ReadonlyMap<string, VoiceFileContextRecord>,
  attachmentId: string,
): string {
  const record = recordByAttachmentId.get(attachmentId);
  return record === undefined
    ? ""
    : formatComposerContextReference({
        kind: "file",
        contextId: record.contextId,
        label: record.label,
      });
}

/**
 * Restores inline `[Voice](t3-context://v1/file/...)` references for all voice slots
 * so queued edits uniformly keep voice recordings as editable inline chips.
 */
export function restoreVoiceContextTokens(input: {
  readonly text: string;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly voiceTranscripts?: ReadonlyArray<VoiceTranscriptEntry> | undefined;
}): string {
  if (!input.voiceTranscripts || input.voiceTranscripts.length === 0) return input.text;
  const recordByAttachmentId = voiceContextRecordsByAttachmentId(input.context);
  return rewriteVoiceSpans(input.text, input.voiceTranscripts, (entry) =>
    voiceContextTokenReplacement(recordByAttachmentId, entry.attachmentId),
  );
}

/**
 * Restores inline `[Voice](t3-context://v1/file/...)` references for pending/failed voice
 * slots while keeping completed transcripts as plain text.
 */
export function restorePendingVoiceContextTokens(input: {
  readonly text: string;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly voiceTranscripts?: ReadonlyArray<VoiceTranscriptEntry> | undefined;
}): string {
  if (!input.voiceTranscripts || input.voiceTranscripts.length === 0) return input.text;
  const recordByAttachmentId = voiceContextRecordsByAttachmentId(input.context);
  return rewriteVoiceSpans(input.text, input.voiceTranscripts, (entry) =>
    entry.status === "completed"
      ? undefined
      : voiceContextTokenReplacement(recordByAttachmentId, entry.attachmentId),
  );
}

/** Prepares a message's text for provider dispatch, restoring pending inline voice tokens. */
export function voiceMessageTextForProvider(input: {
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly voiceTranscripts?: ReadonlyArray<VoiceTranscriptEntry> | undefined;
}): string {
  const restored = restorePendingVoiceContextTokens(input);
  return restored.length === 0 && input.attachments.length > 0
    ? ATTACHMENT_ONLY_BOOTSTRAP_PROMPT
    : restored;
}
