import {
  isProviderAvailable,
  isProviderVoiceTranscriptionCapable,
  type ServerProvider,
} from "@t3tools/contracts/server";
import { type EnvironmentId, MessageId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  SERVER_MODEL_DICTATION_MAX_METADATA_BYTES,
  SERVER_MODEL_DICTATION_MAX_QUOTED_TEXT_CHARS,
  type ServerModelDictationContext,
  ServerModelDictationMetadata,
  VOICE_TRANSCRIPTION_FAILED_MARKER,
  VOICE_TRANSCRIPTION_PENDING_MARKER,
  type VoiceMessageTranscriptApplyOutcome,
  type VoiceMessageTranscriptEntry,
  type VoiceMessageTranscripts,
} from "@t3tools/contracts/fork/voiceTranscription";
import { SILENT_TRIGGER_MESSAGE_ID_PREFIX } from "@t3tools/contracts/fork/threadSendOptions";
import {
  type TreeChatNodeVoice,
  type TreeChatVoiceAttachment,
  TreeNodeId,
} from "@t3tools/contracts/fork/treeChat";
import type { ChatAttachment, ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type { SpeechAudioEncoding, SpeechTranscriptionOptions } from "@t3tools/contracts/speech";
import * as Schema from "effect/Schema";

import {
  collectComposerContextReferences,
  isAttachmentOnlyBootstrapPrompt,
  stripAttachmentOnlyBootstrapPrompt,
} from "../composerContextReferences.ts";
import { disarmSlashCommands } from "../model.ts";
import {
  decodeSpeechUploadFrame,
  encodeSpeechUploadFrame,
  voiceMessageDuration,
  type SpeechUpload,
} from "../speech.ts";
import { extractLiveVoiceContext } from "./liveVoicePrompt.ts";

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

function voiceTranscriptionReasoningDescriptor(model: ServerProvider["models"][number]) {
  const descriptor = model.capabilities?.optionDescriptors?.find(
    (entry) =>
      entry.type === "select" &&
      (entry.role === "reasoning" || entry.id === "thought_level" || entry.id === "thinking_level"),
  );
  return descriptor?.type === "select" ? descriptor : null;
}

export function defaultVoiceTranscriptionModelOptions(
  model: ServerProvider["models"][number],
): ModelSelection["options"] {
  const reasoning = voiceTranscriptionReasoningDescriptor(model);
  const value =
    reasoning?.options.find((option) => option.id === DEFAULT_VOICE_TRANSCRIPTION_THOUGHT_LEVEL)
      ?.id ?? reasoning?.options[0]?.id;
  return reasoning && value ? [{ id: reasoning.id, value }] : undefined;
}

export function filterVoiceTranscriptionProviders(
  providers: ReadonlyArray<ServerProvider> | null | undefined,
): ReadonlyArray<ServerProvider> {
  if (providers == null) return [];
  return providers
    .filter(isProviderVoiceTranscriptionCapable)
    .map((provider) => ({
      ...provider,
      models: provider.models.filter((model) => model.supportsAudioInput === true),
    }))
    .filter((provider) => provider.models.length > 0);
}

export function resolveVoiceTranscriptionPickerState(
  settings: Pick<ServerSettings, "voiceTranscriptionModelSelection" | "projectSettingsOverrides">,
  providers: ReadonlyArray<ServerProvider> | null | undefined,
  projectId?: ProjectId | null,
): {
  readonly voiceProviders: ReadonlyArray<ServerProvider>;
  readonly selection: ModelSelection | null;
  readonly savedAvailable: boolean;
  readonly defaultOptions: ModelSelection["options"];
} {
  const voiceProviders = filterVoiceTranscriptionProviders(providers);
  const scope = { settings, projectId: projectId ?? null };
  const enabledProviders = voiceProviders.filter((provider) =>
    isProviderEnabledForVoiceTranscription(provider, scope),
  );
  const saved = settings.voiceTranscriptionModelSelection;
  if (saved !== null) {
    const match = enabledProviders
      .find((provider) => provider.instanceId === saved.instanceId)
      ?.models.find(
        (model) => model.slug === saved.model || model.aliases?.includes(saved.model) === true,
      );
    return {
      voiceProviders,
      selection: saved,
      savedAvailable: match !== undefined,
      defaultOptions: match ? defaultVoiceTranscriptionModelOptions(match) : undefined,
    };
  }
  const defaultProvider = enabledProviders[0];
  const defaultModel =
    defaultProvider?.models.find(
      (model) =>
        model.slug === DEFAULT_VOICE_TRANSCRIPTION_MODEL ||
        model.aliases?.includes(DEFAULT_VOICE_TRANSCRIPTION_MODEL) === true,
    ) ?? defaultProvider?.models[0];
  const defaultOptions = defaultModel
    ? defaultVoiceTranscriptionModelOptions(defaultModel)
    : undefined;
  return {
    voiceProviders,
    selection:
      defaultProvider && defaultModel
        ? {
            instanceId: defaultProvider.instanceId,
            model: defaultModel.slug,
            ...(defaultOptions ? { options: defaultOptions } : {}),
          }
        : null,
    savedAvailable: true,
    defaultOptions,
  };
}

export interface VoiceTranscriptionChoiceRow {
  readonly key: string;
  readonly label: string;
  readonly description?: string;
  readonly selected: boolean;
  readonly selection: ModelSelection | null;
}

export function buildVoiceTranscriptionChoiceRows(
  providers: ReadonlyArray<ServerProvider> | null | undefined,
  saved: ModelSelection | null,
): ReadonlyArray<VoiceTranscriptionChoiceRow> {
  const voiceProviders = filterVoiceTranscriptionProviders(providers).filter((provider) =>
    isProviderEnabledForVoiceTranscription(provider),
  );
  if (voiceProviders.length === 0 && saved === null) return [];
  const rows: Array<VoiceTranscriptionChoiceRow> = [
    {
      key: "default",
      label: "Default (Gemini Helium · Medium)",
      selected: saved === null,
      selection: null,
    },
  ];
  let selectedModel: ServerProvider["models"][number] | undefined;
  const displayNameCounts = new Map<string, number>();
  for (const provider of voiceProviders) {
    const label = provider.displayName?.trim() || provider.instanceId;
    displayNameCounts.set(label, (displayNameCounts.get(label) ?? 0) + 1);
  }
  for (const provider of voiceProviders) {
    const baseLabel = provider.displayName?.trim() || provider.instanceId;
    const providerDescription =
      voiceProviders.length <= 1
        ? undefined
        : (displayNameCounts.get(baseLabel) ?? 0) > 1 && baseLabel !== provider.instanceId
          ? `${baseLabel} (${provider.instanceId})`
          : baseLabel;
    for (const model of provider.models) {
      const selected =
        saved?.instanceId === provider.instanceId &&
        (saved.model === model.slug || model.aliases?.includes(saved.model) === true);
      if (selected) selectedModel = model;
      const options = defaultVoiceTranscriptionModelOptions(model);
      rows.push({
        key: `${provider.instanceId}:${model.slug}`,
        label: model.name,
        ...(providerDescription ? { description: providerDescription } : {}),
        selected,
        selection:
          selected && saved !== null
            ? saved
            : {
                instanceId: provider.instanceId,
                model: model.slug,
                ...(options ? { options } : {}),
              },
      });
    }
  }
  if (saved !== null && selectedModel === undefined) {
    rows.push({
      key: `unavailable:${saved.instanceId}:${saved.model}`,
      label: `${saved.model} (unavailable)`,
      selected: true,
      selection: saved,
    });
  }
  const reasoning = selectedModel ? voiceTranscriptionReasoningDescriptor(selectedModel) : null;
  if (saved !== null && reasoning !== null) {
    const active =
      saved.options?.find(
        (option) =>
          option.id === reasoning.id ||
          option.id === "thought_level" ||
          option.id === "thinking_level",
      )?.value ?? DEFAULT_VOICE_TRANSCRIPTION_THOUGHT_LEVEL;
    for (const option of reasoning.options) {
      rows.push({
        key: `thought:${option.id}`,
        label: `Thinking: ${option.label}`,
        selected: active === option.id,
        selection: {
          instanceId: saved.instanceId,
          model: saved.model,
          options: [{ id: reasoning.id, value: option.id }],
        },
      });
    }
  }
  return rows;
}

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

function voiceEntryText(
  entry: Pick<VoiceMessageTranscriptEntry, "status" | "transcript">,
  mode: "display" | "completed-only",
): string {
  if (entry.status === "completed") return entry.transcript ?? "";
  if (mode === "completed-only") return "";
  return entry.status === "failed"
    ? VOICE_TRANSCRIPTION_FAILED_MARKER
    : VOICE_TRANSCRIPTION_PENDING_MARKER;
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
    const piece = voiceEntryText(segment.entry, input.mode);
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
  const voiceText = voiceEntryText(voice, mode);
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
      .flatMap((id) => input.voiceTranscripts[id] ?? [])
      .map((entry) => voiceEntryText(entry, "display"))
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

  const text = renderVoiceMessageText({
    text: input.text,
    attachments: input.attachments,
    context: input.context,
    voiceTranscripts: input.voiceTranscripts,
    mode: "display",
  });
  return {
    text: extractLiveVoiceContext(input.context) === null ? text : disarmSlashCommands(text),
    attachments: remainingAttachments,
    ...(remainingContext === undefined ? {} : { context: remainingContext }),
  };
}

const decodeServerModelDictationMetadata = Schema.decodeUnknownSync(
  Schema.fromJsonString(ServerModelDictationMetadata),
);
const encodeServerModelDictationMetadata = Schema.encodeSync(
  Schema.fromJsonString(ServerModelDictationMetadata),
);

function normalizeServerModelDictationContext(
  context: ServerModelDictationContext | undefined,
): ServerModelDictationContext | undefined {
  if (context === undefined) return undefined;
  const quoted = context.quotedText?.replace(/\r\n?/g, "\n").trim();
  const quotedText =
    quoted && quoted.length > 0
      ? quoted.length <= SERVER_MODEL_DICTATION_MAX_QUOTED_TEXT_CHARS
        ? quoted
        : `${quoted.slice(0, SERVER_MODEL_DICTATION_MAX_QUOTED_TEXT_CHARS - 1).trimEnd()}…`
      : undefined;
  const normalized: ServerModelDictationContext = {
    ...(context.threadId !== undefined ? { threadId: context.threadId } : {}),
    ...(context.projectId !== undefined ? { projectId: context.projectId } : {}),
    ...(context.messageId !== undefined ? { messageId: context.messageId } : {}),
    ...(context.treeParentNodeId !== undefined
      ? { treeParentNodeId: context.treeParentNodeId }
      : {}),
    ...(quotedText !== undefined ? { quotedText } : {}),
  };
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function encodeServerModelDictationRequest(
  pcm: SpeechUpload,
  options: SpeechTranscriptionOptions,
  context?: ServerModelDictationContext,
): Uint8Array<ArrayBuffer> {
  const normalizedContext = normalizeServerModelDictationContext(context);
  return encodeSpeechUploadFrame(
    pcm,
    encodeServerModelDictationMetadata({
      options,
      ...(normalizedContext !== undefined ? { context: normalizedContext } : {}),
    }),
    SERVER_MODEL_DICTATION_MAX_METADATA_BYTES,
  );
}

export function decodeServerModelDictationRequest(body: Uint8Array): {
  readonly audio: Uint8Array;
  readonly encoding: SpeechAudioEncoding | "m4a";
  readonly options: SpeechTranscriptionOptions;
  readonly context: ServerModelDictationContext | undefined;
} {
  const { audio, encoding, metadataJson } = decodeSpeechUploadFrame(
    body,
    SERVER_MODEL_DICTATION_MAX_METADATA_BYTES,
  );
  const metadata = decodeServerModelDictationMetadata(metadataJson);
  return { audio, encoding, options: metadata.options, context: metadata.context };
}

export function scopeServerModelDictationContext(input: {
  readonly destinationEnvironmentId: EnvironmentId;
  readonly draftEnvironmentId: EnvironmentId;
  readonly context: ServerModelDictationContext | undefined;
}): ServerModelDictationContext | undefined {
  if (input.context === undefined || input.destinationEnvironmentId !== input.draftEnvironmentId) {
    return undefined;
  }
  return input.context;
}

type ServerModelDictationStatus =
  | {
      readonly available: true;
      readonly modelLabel: string;
      readonly selection: ModelSelection;
      readonly isDefault: boolean;
    }
  | {
      readonly available: false;
      readonly reason: string;
      readonly configuredModel?: string | undefined;
    };

const NON_AUDIO_GEMINI_PATTERNS = [/(?:^|-)carbon(?:$|-)/, /(?:^|-)orchestrator(?:$|-)/];

/** Only Gemini models outside Carbon and Orchestrator accept inline audio on Antigravity. */
export function antigravityModelSupportsAudioInput(slug: string): boolean {
  const normalized = slug.trim().toLowerCase();
  return (
    normalized.startsWith("gemini-") &&
    !NON_AUDIO_GEMINI_PATTERNS.some((pattern) => pattern.test(normalized))
  );
}

/** Whether `provider` can transcribe audio with `model`, including before its model catalog loads. */
export function isVoiceTranscriptionModelAvailable(
  provider: ServerProvider,
  model: string,
): boolean {
  if (provider.models.length === 0) return antigravityModelSupportsAudioInput(model);
  return provider.models.some(
    (candidate) =>
      candidate.supportsAudioInput === true &&
      (candidate.slug === model || candidate.aliases?.includes(model) === true),
  );
}

export function resolveServerModelDictationStatus(
  settings: Pick<ServerSettings, "voiceTranscriptionModelSelection" | "projectSettingsOverrides">,
  providers: ReadonlyArray<ServerProvider> | null | undefined,
  projectId?: ProjectId | null,
): ServerModelDictationStatus {
  const scope = { settings, projectId: projectId ?? null };
  const enabledProviders = (providers ?? []).filter((provider) =>
    isProviderEnabledForVoiceTranscription(provider, scope),
  );
  const saved = settings.voiceTranscriptionModelSelection;
  if (saved !== null) {
    const provider = enabledProviders.find(
      (candidate) =>
        candidate.instanceId === saved.instanceId &&
        isVoiceTranscriptionModelAvailable(candidate, saved.model),
    );
    if (provider === undefined) {
      return {
        available: false,
        reason:
          "The configured voice transcription model is unavailable or does not support audio input.",
        configuredModel: saved.model,
      };
    }
    const modelName =
      provider.models.find(
        (candidate) =>
          candidate.slug === saved.model || candidate.aliases?.includes(saved.model) === true,
      )?.name ?? saved.model;
    return {
      available: true,
      modelLabel: modelName,
      selection: saved,
      isDefault: false,
    };
  }
  const provider = enabledProviders.find(
    (candidate) =>
      candidate.models.length === 0 ||
      candidate.models.some((model) => model.supportsAudioInput === true),
  );
  if (provider === undefined) {
    return {
      available: false,
      reason: "No ready Antigravity provider instance is available for voice transcription.",
    };
  }
  const audioModels = provider.models.filter((model) => model.supportsAudioInput === true);
  const defaultModel =
    audioModels.find(
      (model) =>
        model.slug === DEFAULT_VOICE_TRANSCRIPTION_MODEL ||
        model.aliases?.includes(DEFAULT_VOICE_TRANSCRIPTION_MODEL) === true,
    ) ?? audioModels[0];
  const modelSlug = defaultModel?.slug ?? DEFAULT_VOICE_TRANSCRIPTION_MODEL;
  return {
    available: true,
    modelLabel: `Default (${defaultModel?.name ?? modelSlug})`,
    selection: {
      instanceId: provider.instanceId,
      model: modelSlug,
    },
    isDefault: true,
  };
}

export const NO_VOICE_DETECTED_TRANSCRIPT = "[Voice not detected]" as const;

const SILENT_PCM16_PEAK = 32;
const SILENT_FLOAT32_PEAK = SILENT_PCM16_PEAK / 32_768;
const WAV_TAG_RIFF = 0x52494646;
const WAV_TAG_WAVE = 0x57415645;
const WAV_TAG_FMT = 0x666d7420;
const WAV_TAG_DATA = 0x64617461;

export function isSilentVoiceSamples(
  samples: Float32Array | { readonly s16le: Uint8Array },
): boolean {
  if (samples instanceof Float32Array) {
    for (let index = 0; index < samples.length; index += 1) {
      if (Math.abs(samples[index]!) >= SILENT_FLOAT32_PEAK) return false;
    }
    return true;
  }
  const bytes = samples.s16le;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let offset = 0; offset + 2 <= bytes.byteLength; offset += 2) {
    if (Math.abs(view.getInt16(offset, true)) >= SILENT_PCM16_PEAK) return false;
  }
  return true;
}

export function isSilentWavAudio(bytes: Uint8Array, mimeType?: string | undefined): boolean {
  const mime = mimeType?.split(";", 1)[0]?.trim().toLowerCase();
  if (mime !== undefined && mime !== "" && mime !== "audio/wav" && mime !== "audio/x-wav") {
    return false;
  }
  if (bytes.byteLength < 44) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, false) !== WAV_TAG_RIFF || view.getUint32(8, false) !== WAV_TAG_WAVE) {
    return false;
  }
  const riffEnd = Math.min(bytes.byteLength, 8 + view.getUint32(4, true));
  if (riffEnd < 44) return false;

  let pcm16 = false;
  let data: Uint8Array | undefined;
  let offset = 12;
  while (offset + 8 <= riffEnd) {
    const chunkId = view.getUint32(offset, false);
    const chunkSize = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const end = start + chunkSize;
    if (end > riffEnd) return false;
    if (chunkId === WAV_TAG_FMT) {
      if (chunkSize < 16) return false;
      const format = view.getUint16(start, true);
      const bitsPerSample = view.getUint16(start + 14, true);
      pcm16 = format === 1 && bitsPerSample === 16;
    } else if (chunkId === WAV_TAG_DATA) {
      data = bytes.subarray(start, end);
    }
    offset = end + (chunkSize & 1);
  }
  return pcm16 && data !== undefined ? isSilentVoiceSamples({ s16le: data }) : false;
}
