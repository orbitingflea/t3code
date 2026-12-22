import {
  isProviderAvailable,
  isProviderVoiceTranscriptionCapable,
  MessageId,
  SILENT_TRIGGER_MESSAGE_ID_PREFIX,
  TreeNodeId,
  VOICE_TRANSCRIPTION_FAILED_MARKER,
  VOICE_TRANSCRIPTION_PENDING_MARKER,
  type ChatAttachment,
  type ChatFileAttachment,
  type OrchestrationMessageContext,
  type ProjectId,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
  type TreeChatNodeVoice,
  type TreeChatVoiceAttachment,
  type VoiceMessageTranscriptApplyOutcome,
  type VoiceMessageTranscriptEntry,
  type VoiceMessageTranscripts,
} from "@t3tools/contracts";

import {
  collectComposerContextReferences,
  isAttachmentOnlyBootstrapPrompt,
  stripAttachmentOnlyBootstrapPrompt,
} from "../composerContextReferences.ts";
import { voiceMessageDuration } from "../speech.ts";

export function isChatVoiceAttachment(
  attachment: ChatAttachment,
): attachment is ChatFileAttachment {
  return (
    attachment.type === "file" &&
    (attachment.mimeType === "audio/wav" || attachment.mimeType === "audio/mp4") &&
    voiceMessageDuration(attachment) !== null
  );
}

export function hasChatVoiceAttachments(attachments: ReadonlyArray<ChatAttachment>): boolean {
  return attachments.some(isChatVoiceAttachment);
}

export function modelSupportsNativeAudioInput(
  providers: ReadonlyArray<ServerProvider> | null | undefined,
  selection: { readonly instanceId: ProviderInstanceId; readonly model: string } | null | undefined,
): boolean {
  if (providers == null || selection == null) return false;
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  if (provider === undefined) return false;
  const model = provider.models.find(
    (candidate) =>
      candidate.slug === selection.model || candidate.aliases?.includes(selection.model) === true,
  );
  return model?.supportsAudioInput === true;
}

export type VoiceTranscriptionProviderScope = {
  readonly settings?: Pick<ServerSettings, "projectSettingsOverrides"> | null | undefined;
  readonly projectId?: ProjectId | null | undefined;
};

export function isProviderDisabledForProject(
  instanceId: ProviderInstanceId,
  scope?: VoiceTranscriptionProviderScope,
): boolean {
  if (scope?.projectId == null || scope.settings == null) return false;
  return (
    scope.settings.projectSettingsOverrides[scope.projectId]?.providerInstances?.[instanceId]
      ?.enabled === false
  );
}

export function isProviderEnabledForVoiceTranscription(
  provider: ServerProvider,
  scope?: VoiceTranscriptionProviderScope,
): boolean {
  return (
    provider.enabled &&
    !isProviderDisabledForProject(provider.instanceId, scope) &&
    provider.installed &&
    provider.status === "ready" &&
    isProviderAvailable(provider) &&
    isProviderVoiceTranscriptionCapable(provider)
  );
}

function hasVoiceTranscriptionProvider(
  providers: ReadonlyArray<ServerProvider> | null | undefined,
  scope?: VoiceTranscriptionProviderScope,
): boolean {
  return (
    providers?.some((provider) => isProviderEnabledForVoiceTranscription(provider, scope)) === true
  );
}

export const DEFAULT_VOICE_TRANSCRIPTION_MODEL = "gemini-helium";
export const DEFAULT_VOICE_TRANSCRIPTION_THOUGHT_LEVEL = "medium";

export function canRecordRawAudioForModel(
  providers: ReadonlyArray<ServerProvider> | null | undefined,
  selection: { readonly instanceId: ProviderInstanceId; readonly model: string } | null | undefined,
  scope?: VoiceTranscriptionProviderScope,
): boolean {
  if (selection == null) return false;
  return (
    modelSupportsNativeAudioInput(providers, selection) ||
    hasVoiceTranscriptionProvider(providers, scope)
  );
}

export function hasVoiceTranscripts(
  voiceTranscripts: VoiceMessageTranscripts | undefined,
): boolean {
  return voiceTranscripts !== undefined && Object.keys(voiceTranscripts).length > 0;
}

export function hasPendingVoiceTranscripts(
  voiceTranscripts: VoiceMessageTranscripts | undefined,
): boolean {
  if (voiceTranscripts === undefined) return false;
  return Object.values(voiceTranscripts).some((entry) => entry.status === "pending");
}

export function hasCompletedVoiceTranscripts(
  voiceTranscripts: VoiceMessageTranscripts | undefined,
): boolean {
  if (voiceTranscripts === undefined) return false;
  return Object.values(voiceTranscripts).some((entry) => entry.status === "completed");
}

export function normalizeVoiceTranscriptText(text: string): string {
  return text.replace(/\r\n?/g, "\n").trim();
}

export function buildInitialVoiceTranscripts(input: {
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly nowIso: string;
  readonly existing?: VoiceMessageTranscripts | undefined;
}): VoiceMessageTranscripts | undefined {
  const voiceAttachments = input.attachments.filter(isChatVoiceAttachment);
  if (voiceAttachments.length === 0) return undefined;

  const entries: Record<string, VoiceMessageTranscriptEntry> = {};
  for (const attachment of voiceAttachments) {
    entries[attachment.id] = input.existing?.[attachment.id] ?? {
      status: "pending",
      updatedAt: input.nowIso,
    };
  }
  return entries;
}

export function applyVoiceTranscriptOutcome(input: {
  readonly voiceTranscripts: VoiceMessageTranscripts | undefined;
  readonly attachmentId: string;
  readonly outcome: VoiceMessageTranscriptApplyOutcome;
  readonly nowIso: string;
}): VoiceMessageTranscripts | null {
  const { voiceTranscripts, attachmentId, outcome, nowIso } = input;
  const existing = voiceTranscripts?.[attachmentId];
  if (existing === undefined || existing.status === "completed") return null;

  return {
    ...voiceTranscripts,
    [attachmentId]:
      outcome.status === "completed"
        ? { status: "completed", transcript: outcome.transcript, updatedAt: nowIso }
        : { status: "failed", error: outcome.error, updatedAt: nowIso },
  };
}

export function retryVoiceTranscripts(input: {
  readonly voiceTranscripts: VoiceMessageTranscripts | undefined;
  readonly attachmentId?: string | undefined;
  readonly nowIso: string;
}): VoiceMessageTranscripts | null {
  const { voiceTranscripts, attachmentId, nowIso } = input;
  if (voiceTranscripts === undefined) return null;

  let changed = false;
  const next: Record<string, VoiceMessageTranscriptEntry> = {};
  for (const [id, entry] of Object.entries(voiceTranscripts)) {
    if (entry.status === "failed" && (attachmentId === undefined || id === attachmentId)) {
      changed = true;
      next[id] = { status: "pending", updatedAt: nowIso };
    } else {
      next[id] = entry;
    }
  }
  return changed ? next : null;
}

export type VoiceMessageSegment =
  | { readonly type: "text"; readonly start: number; readonly text: string }
  | {
      readonly type: "voice";
      readonly attachmentId: string;
      readonly entry: VoiceMessageTranscriptEntry;
    };

export function splitVoiceMessageSegments(input: {
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly voiceTranscripts?: VoiceMessageTranscripts | undefined;
}): ReadonlyArray<VoiceMessageSegment> {
  const { text, attachments, context, voiceTranscripts } = input;
  if (!hasVoiceTranscripts(voiceTranscripts) || voiceTranscripts === undefined) {
    return text.length > 0 ? [{ type: "text", start: 0, text }] : [];
  }

  const rawText = isAttachmentOnlyBootstrapPrompt(text)
    ? stripAttachmentOnlyBootstrapPrompt(text)
    : text;

  const attachmentIdByContextId = new Map<string, string>();
  for (const record of context?.records ?? []) {
    if (
      record.kind === "file" &&
      "attachmentId" in record &&
      Object.hasOwn(voiceTranscripts, record.attachmentId)
    ) {
      attachmentIdByContextId.set(record.contextId, record.attachmentId);
    }
  }

  const segments: Array<VoiceMessageSegment> = [];
  const emitted = new Set<string>();
  let cursor = 0;

  for (const occurrence of collectComposerContextReferences(rawText)) {
    if (occurrence.kind !== "file") continue;
    const attachmentId = attachmentIdByContextId.get(occurrence.contextId);
    if (attachmentId === undefined) continue;
    const entry = voiceTranscripts[attachmentId];
    if (entry === undefined) continue;
    if (occurrence.start > cursor) {
      segments.push({ type: "text", start: cursor, text: rawText.slice(cursor, occurrence.start) });
    }
    if (!emitted.has(attachmentId)) {
      emitted.add(attachmentId);
      segments.push({ type: "voice", attachmentId, entry });
    }
    cursor = occurrence.end;
  }

  if (cursor < rawText.length) {
    segments.push({ type: "text", start: cursor, text: rawText.slice(cursor) });
  }

  const attachmentOrder = [
    ...attachments
      .filter((attachment) => Object.hasOwn(voiceTranscripts, attachment.id))
      .map((a) => a.id),
    ...Object.keys(voiceTranscripts),
  ];
  for (const attachmentId of attachmentOrder) {
    if (emitted.has(attachmentId)) continue;
    const entry = voiceTranscripts[attachmentId];
    if (entry === undefined) continue;
    emitted.add(attachmentId);
    segments.push({ type: "voice", attachmentId, entry });
  }

  return segments;
}

export function renderVoiceMessageText(input: {
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly voiceTranscripts?: VoiceMessageTranscripts | undefined;
  readonly mode: "display" | "completed-only";
}): string {
  if (!hasVoiceTranscripts(input.voiceTranscripts)) return input.text;

  const segments = splitVoiceMessageSegments(input);
  let output = "";
  for (const segment of segments) {
    if (segment.type === "text") {
      output += segment.text;
      continue;
    }
    const piece =
      segment.entry.status === "completed"
        ? (segment.entry.transcript ?? "")
        : input.mode === "completed-only"
          ? ""
          : segment.entry.status === "failed"
            ? VOICE_TRANSCRIPTION_FAILED_MARKER
            : VOICE_TRANSCRIPTION_PENDING_MARKER;
    if (piece.length === 0) continue;
    if (output.length > 0 && !/[\s\n]$/.test(output)) {
      output += "\n\n";
    }
    output += piece;
  }
  return output;
}

export function completedVoiceMessageText(input: {
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly voiceTranscripts?: VoiceMessageTranscripts | undefined;
}): string {
  return renderVoiceMessageText({ ...input, mode: "completed-only" });
}

const TREE_CHAT_VOICE_MESSAGE_PREFIX = `${SILENT_TRIGGER_MESSAGE_ID_PREFIX}tree-chat:`;

export function treeChatVoiceMessageId(nodeId: TreeNodeId): MessageId {
  return MessageId.make(`${TREE_CHAT_VOICE_MESSAGE_PREFIX}${nodeId}`);
}

export function parseTreeChatVoiceNodeId(messageId: string): TreeNodeId | null {
  if (!messageId.startsWith(TREE_CHAT_VOICE_MESSAGE_PREFIX)) return null;
  const raw = messageId.slice(TREE_CHAT_VOICE_MESSAGE_PREFIX.length);
  return raw.length > 0 ? TreeNodeId.make(raw) : null;
}

export function treeVoiceToFileAttachment(voice: TreeChatVoiceAttachment): ChatFileAttachment {
  return {
    type: "file",
    id: voice.attachmentId,
    name: voice.fileName,
    mimeType: voice.mimeType,
    sizeBytes: voice.sizeBytes,
  };
}

export function formatTreeChatNodeText(
  node: {
    readonly text: string;
    readonly voice?: TreeChatNodeVoice | undefined;
  },
  mode: "display" | "completed-only" = "display",
): string {
  const voice = node.voice;
  if (voice === undefined) return node.text;
  const typed = node.text.trim();
  const voiceText =
    voice.status === "completed"
      ? (voice.transcript?.trim() ?? "")
      : mode === "completed-only"
        ? ""
        : voice.status === "failed"
          ? VOICE_TRANSCRIPTION_FAILED_MARKER
          : VOICE_TRANSCRIPTION_PENDING_MARKER;
  if (typed.length === 0) return voiceText;
  if (voiceText.length === 0) return typed;
  return `${typed}\n\n${voiceText}`;
}

const TREE_CHAT_VOICE_PLACEHOLDERS = [
  "[Voice recording attached, listen to the attached audio file.]",
  "[Voice message attached, listen to the attached audio file.]",
] as const;

export function rewriteVoiceMessageForNonAudioModel(input: {
  readonly messageId: MessageId;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly voiceTranscripts: VoiceMessageTranscripts;
}): {
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
} {
  const voiceAttachmentIds = new Set(
    input.attachments.filter(isChatVoiceAttachment).map((attachment) => attachment.id),
  );
  const remainingAttachments = input.attachments.filter(
    (attachment) => !voiceAttachmentIds.has(attachment.id),
  );
  const remainingRecords = input.context?.records.filter(
    (record) =>
      !(
        record.kind === "file" &&
        "attachmentId" in record &&
        voiceAttachmentIds.has(record.attachmentId)
      ),
  );
  const remainingContext =
    input.context === undefined || remainingRecords === undefined || remainingRecords.length === 0
      ? undefined
      : { ...input.context, records: remainingRecords };

  if (parseTreeChatVoiceNodeId(input.messageId) !== null) {
    const transcript = [...voiceAttachmentIds]
      .map((id) => input.voiceTranscripts[id]?.transcript?.trim() ?? "")
      .filter((part) => part.length > 0)
      .join("\n\n");
    let text = input.text;
    const placeholder = TREE_CHAT_VOICE_PLACEHOLDERS.find((entry) => text.includes(entry));
    if (placeholder !== undefined) {
      text = text.replace(placeholder, () => transcript);
    } else if (transcript.length > 0) {
      text = text.length > 0 ? `${text}\n\n${transcript}` : transcript;
    }
    return {
      text,
      attachments: remainingAttachments,
      ...(remainingContext === undefined ? {} : { context: remainingContext }),
    };
  }

  return {
    text: renderVoiceMessageText({
      text: input.text,
      attachments: input.attachments,
      context: input.context,
      voiceTranscripts: input.voiceTranscripts,
      mode: "completed-only",
    }),
    attachments: remainingAttachments,
    ...(remainingContext === undefined ? {} : { context: remainingContext }),
  };
}
