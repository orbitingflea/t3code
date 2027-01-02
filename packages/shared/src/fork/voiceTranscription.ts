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
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import type { SpeechAudioEncoding, SpeechTranscriptionOptions } from "@t3tools/contracts/speech";
import * as Schema from "effect/Schema";

import {
  collectComposerContextReferences,
  isAttachmentOnlyBootstrapPrompt,
  restoreAttachmentOnlyBootstrapPrompt,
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
import { insertSelectionMarks, liveVoiceSelectionsOf } from "./liveVoiceSelections.ts";
import { withoutWebhookUrlToken, withoutWebhookUrlTokenWithOffsets } from "./webhookUrlToken.ts";

export { WITHHELD, withoutWebhookUrlToken } from "./webhookUrlToken.ts";

const VOICE_AUDIO_MIME_TYPES: ReadonlySet<string> = new Set([
  "audio/wav",
  "audio/x-wav",
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
]);

function isVoiceAudioMimeType(mimeType: string): boolean {
  const base = mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return VOICE_AUDIO_MIME_TYPES.has(base);
}

export interface ChatVoiceMessage {
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
}

/**
 * The message's recordings. Only the app's own recorder has fixed file names, so every audio file
 * of a spoken message counts, while other messages need the name to tell one from an audio file.
 */
export function chatVoiceAttachments(message: ChatVoiceMessage): ReadonlyArray<ChatFileAttachment> {
  const liveVoice = extractLiveVoiceContext(message.context);
  const spoken = liveVoice !== null && liveVoice.surface !== "typed";
  return message.attachments.filter(
    (attachment): attachment is ChatFileAttachment =>
      attachment.type === "file" &&
      isVoiceAudioMimeType(attachment.mimeType) &&
      (spoken || voiceMessageDuration(attachment) !== null),
  );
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

type VoiceTranscriptionProviderScope = {
  readonly settings?:
    | Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">
    | null
    | undefined;
  /** Absent asks about any project, as Settings does; null is a recording outside every project. */
  readonly projectId?: ProjectId | null | undefined;
};

export function isProviderEnabledForVoiceTranscription(
  provider: ServerProvider,
  scope?: VoiceTranscriptionProviderScope,
): boolean {
  return (
    provider.enabled &&
    // One project's override enables the instance machine-wide, so ask the settings per project.
    (scope?.settings == null ||
      scope.projectId === undefined ||
      resolveProjectProviderInstanceEnabled(
        scope.settings,
        scope.projectId,
        provider.instanceId,
      )) &&
    provider.installed &&
    provider.status === "ready" &&
    isProviderAvailable(provider) &&
    isProviderVoiceTranscriptionCapable(provider)
  );
}

const DEFAULT_VOICE_TRANSCRIPTION_MODEL = "gemini-helium";
const DEFAULT_VOICE_TRANSCRIPTION_THOUGHT_LEVEL = "medium";
/** Antigravity 1.3 put the thinking level in the model ID, and saved settings can still hold one. */
const LEGACY_THOUGHT_LEVEL_SUFFIX = /-(minimal|low|medium|high)$/;

type VoiceTranscriptionModel = ServerProvider["models"][number];

const NON_AUDIO_GEMINI_PATTERNS = [/(?:^|-)carbon(?:$|-)/, /(?:^|-)orchestrator(?:$|-)/];

/** Only Gemini models outside Carbon and Orchestrator accept inline audio on Antigravity. */
export function antigravityModelSupportsAudioInput(slug: string): boolean {
  const normalized = slug.trim().toLowerCase();
  return (
    normalized.startsWith("gemini-") &&
    !NON_AUDIO_GEMINI_PATTERNS.some((pattern) => pattern.test(normalized))
  );
}

const unlistedAudioModel = (slug: string, name: string): VoiceTranscriptionModel => ({
  slug,
  name,
  isCustom: false,
  supportsAudioInput: true,
  capabilities: null,
});

/** A ready provider reports no models until its catalog loads, but it always has the default one. */
function voiceTranscriptionModels(
  provider: ServerProvider,
): ReadonlyArray<VoiceTranscriptionModel> {
  return provider.models.length === 0
    ? [unlistedAudioModel(DEFAULT_VOICE_TRANSCRIPTION_MODEL, "Gemini Helium")]
    : provider.models.filter((model) => model.supportsAudioInput === true);
}

function findVoiceTranscriptionModel(
  provider: ServerProvider,
  saved: string,
): VoiceTranscriptionModel | undefined {
  const models = voiceTranscriptionModels(provider);
  const listed = (slug: string) =>
    models.find((model) => model.slug === slug || model.aliases?.includes(slug) === true);
  return (
    listed(saved) ??
    listed(saved.replace(LEGACY_THOUGHT_LEVEL_SUFFIX, "")) ??
    (provider.models.length === 0 && antigravityModelSupportsAudioInput(saved)
      ? unlistedAudioModel(saved, saved)
      : undefined)
  );
}

/** Whether `provider` can transcribe audio with `model`, including before its model catalog loads. */
export function isVoiceTranscriptionModelAvailable(
  provider: ServerProvider,
  model: string,
): boolean {
  return findVoiceTranscriptionModel(provider, model) !== undefined;
}

function defaultVoiceTranscriptionTarget(enabledProviders: ReadonlyArray<ServerProvider>) {
  for (const provider of enabledProviders) {
    const model =
      findVoiceTranscriptionModel(provider, DEFAULT_VOICE_TRANSCRIPTION_MODEL) ??
      voiceTranscriptionModels(provider)[0];
    if (model !== undefined) return { provider, model };
  }
  return undefined;
}

type VoiceTranscriptionSettings = Pick<
  ServerSettings,
  "voiceTranscriptionModelSelection" | "providerInstances" | "projectSettingsOverrides"
>;

type VoiceTranscriptionTarget =
  | {
      readonly available: true;
      readonly instanceId: ProviderInstanceId;
      /** The catalog entry to run, or the saved ID while the catalog is still empty. */
      readonly model: VoiceTranscriptionModel;
      readonly thoughtLevel: string;
    }
  | { readonly available: false; readonly reason: string };

export const NO_VOICE_TRANSCRIPTION_PROVIDER =
  "No ready Antigravity provider instance is available for voice transcription.";

/**
 * The provider and model that transcribe a recording. Clients show what this returns and the server
 * runs it. A saved selection that cannot run is an error, never a reason to use the default: that
 * would send the recording to an account the user did not choose.
 */
export function resolveVoiceTranscriptionTarget(
  settings: VoiceTranscriptionSettings | null | undefined,
  providers: ReadonlyArray<ServerProvider> | null | undefined,
  projectId?: ProjectId | null,
): VoiceTranscriptionTarget {
  const enabledProviders = (providers ?? []).filter((provider) =>
    isProviderEnabledForVoiceTranscription(provider, { settings, projectId }),
  );
  const saved = settings?.voiceTranscriptionModelSelection;
  if (saved) {
    const provider = enabledProviders.find(({ instanceId }) => instanceId === saved.instanceId);
    const model = provider && findVoiceTranscriptionModel(provider, saved.model);
    return model
      ? {
          available: true,
          instanceId: saved.instanceId,
          model,
          thoughtLevel: savedThoughtLevel(saved, model),
        }
      : {
          available: false,
          reason:
            "The configured voice transcription model is unavailable or does not support audio input.",
        };
  }
  const target = defaultVoiceTranscriptionTarget(enabledProviders);
  return target
    ? {
        available: true,
        instanceId: target.provider.instanceId,
        model: target.model,
        thoughtLevel: defaultThoughtLevel(target.model).id,
      }
    : { available: false, reason: NO_VOICE_TRANSCRIPTION_PROVIDER };
}

function voiceTranscriptionReasoningDescriptor(model: VoiceTranscriptionModel) {
  const descriptor = model.capabilities?.optionDescriptors?.find(
    (entry) =>
      entry.type === "select" &&
      (entry.role === "reasoning" || entry.id === "thought_level" || entry.id === "thinking_level"),
  );
  return descriptor?.type === "select" ? descriptor : null;
}

function defaultThoughtLevel(model: VoiceTranscriptionModel) {
  const levels = voiceTranscriptionReasoningDescriptor(model)?.options ?? [];
  return (
    levels.find(({ id }) => id === DEFAULT_VOICE_TRANSCRIPTION_THOUGHT_LEVEL) ??
    levels[0] ?? { id: DEFAULT_VOICE_TRANSCRIPTION_THOUGHT_LEVEL, label: "Medium" }
  );
}

function savedThoughtLevel(saved: ModelSelection, model: VoiceTranscriptionModel): string {
  const reasoningId = voiceTranscriptionReasoningDescriptor(model)?.id;
  const option = saved.options?.find(
    ({ id }) => id === reasoningId || id === "thought_level" || id === "thinking_level",
  )?.value;
  if (typeof option === "string" && option.trim().length > 0) return option.trim();
  return LEGACY_THOUGHT_LEVEL_SUFFIX.exec(saved.model)?.[1] ?? defaultThoughtLevel(model).id;
}

export function defaultVoiceTranscriptionModelOptions(
  model: VoiceTranscriptionModel,
): ModelSelection["options"] {
  const reasoning = voiceTranscriptionReasoningDescriptor(model);
  return reasoning && reasoning.options.length > 0
    ? [{ id: reasoning.id, value: defaultThoughtLevel(model).id }]
    : undefined;
}

/** A saved model runs before the account has listed its models, so the choices must hold it too. */
function withModel(
  models: ReadonlyArray<VoiceTranscriptionModel>,
  model: VoiceTranscriptionModel,
): ReadonlyArray<VoiceTranscriptionModel> {
  return models.some(({ slug }) => slug === model.slug) ? models : [...models, model];
}

export function filterVoiceTranscriptionProviders(
  providers: ReadonlyArray<ServerProvider> | null | undefined,
): ReadonlyArray<ServerProvider> {
  return (providers ?? [])
    .filter(isProviderVoiceTranscriptionCapable)
    .map((provider) => ({ ...provider, models: voiceTranscriptionModels(provider) }))
    .filter((provider) => provider.models.length > 0);
}

export function resolveVoiceTranscriptionPickerState(
  settings: VoiceTranscriptionSettings,
  providers: ReadonlyArray<ServerProvider> | null | undefined,
  projectId?: ProjectId | null,
): {
  readonly voiceProviders: ReadonlyArray<ServerProvider>;
  readonly selection: ModelSelection | null;
  readonly savedAvailable: boolean;
  readonly defaultOptions: ModelSelection["options"];
} {
  const target = resolveVoiceTranscriptionTarget(settings, providers, projectId);
  const saved = settings.voiceTranscriptionModelSelection;
  const defaultOptions = target.available
    ? defaultVoiceTranscriptionModelOptions(target.model)
    : undefined;
  // The picker looks the model up in the catalog, which does not hold a saved legacy ID.
  const options =
    saved && target.available
      ? [
          {
            id: voiceTranscriptionReasoningDescriptor(target.model)?.id ?? "thought_level",
            value: target.thoughtLevel,
          },
        ]
      : defaultOptions;
  return {
    voiceProviders: filterVoiceTranscriptionProviders(providers).map((provider) =>
      target.available && provider.instanceId === target.instanceId
        ? { ...provider, models: withModel(provider.models, target.model) }
        : provider,
    ),
    selection: target.available
      ? {
          instanceId: target.instanceId,
          model: target.model.slug,
          ...(options ? { options } : {}),
        }
      : saved,
    savedAvailable: saved === null || target.available,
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

type VoiceTranscriptionChoiceSettings = Pick<
  ServerSettings,
  "voiceTranscriptionModelSelection" | "providerModelPreferences"
>;

function visibleVoiceTranscriptionModels(
  models: ReadonlyArray<VoiceTranscriptionModel>,
  preferences:
    | NonNullable<ServerSettings["providerModelPreferences"]>[ProviderInstanceId]
    | undefined,
  selectedModel: VoiceTranscriptionModel | undefined,
): ReadonlyArray<VoiceTranscriptionModel> {
  const hidden = new Set(preferences?.hiddenModels ?? []);
  const visible = models.filter(
    (model) => model.isCustom || !hidden.has(model.slug) || model.slug === selectedModel?.slug,
  );
  const choices = selectedModel ? [...withModel(visible, selectedModel)] : visible;
  const order = new Map((preferences?.modelOrder ?? []).map((slug, index) => [slug, index]));
  if (order.size > 0) {
    choices.sort(
      (left, right) => (order.get(left.slug) ?? Infinity) - (order.get(right.slug) ?? Infinity),
    );
  }
  return choices;
}

export function buildVoiceTranscriptionChoiceRows(
  providers: ReadonlyArray<ServerProvider> | null | undefined,
  settings: VoiceTranscriptionChoiceSettings,
): ReadonlyArray<VoiceTranscriptionChoiceRow> {
  const saved = settings.voiceTranscriptionModelSelection;
  const voiceProviders = (providers ?? [])
    .filter((provider) => isProviderEnabledForVoiceTranscription(provider))
    .map((provider) => ({ provider, models: voiceTranscriptionModels(provider) }))
    .filter(({ models }) => models.length > 0);
  if (voiceProviders.length === 0 && saved === null) return [];
  const defaultModel = defaultVoiceTranscriptionTarget(
    voiceProviders.map(({ provider }) => provider),
  )?.model;
  const rows: Array<VoiceTranscriptionChoiceRow> = [
    {
      key: "default",
      label: defaultModel
        ? `Default (${defaultModel.name} · ${defaultThoughtLevel(defaultModel).label})`
        : "Default",
      selected: saved === null,
      selection: null,
    },
  ];
  const savedProvider = voiceProviders.find(
    ({ provider }) => provider.instanceId === saved?.instanceId,
  )?.provider;
  const selectedModel =
    saved && savedProvider ? findVoiceTranscriptionModel(savedProvider, saved.model) : undefined;
  const displayNameCounts = new Map<string, number>();
  for (const { provider } of voiceProviders) {
    const label = provider.displayName?.trim() || provider.instanceId;
    displayNameCounts.set(label, (displayNameCounts.get(label) ?? 0) + 1);
  }
  for (const { provider, models } of voiceProviders) {
    const baseLabel = provider.displayName?.trim() || provider.instanceId;
    const providerDescription =
      voiceProviders.length <= 1
        ? undefined
        : (displayNameCounts.get(baseLabel) ?? 0) > 1 && baseLabel !== provider.instanceId
          ? `${baseLabel} (${provider.instanceId})`
          : baseLabel;
    const choices = visibleVoiceTranscriptionModels(
      models,
      settings.providerModelPreferences?.[provider.instanceId],
      provider === savedProvider ? selectedModel : undefined,
    );
    for (const model of choices) {
      const selected = provider === savedProvider && model.slug === selectedModel?.slug;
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
  if (saved === null) return rows;
  if (selectedModel === undefined) {
    rows.push({
      key: `unavailable:${saved.instanceId}:${saved.model}`,
      label: `${saved.model} (unavailable)`,
      selected: true,
      selection: saved,
    });
    return rows;
  }
  const reasoning = voiceTranscriptionReasoningDescriptor(selectedModel);
  if (reasoning === null) return rows;
  const active = savedThoughtLevel(saved, selectedModel);
  for (const option of reasoning.options) {
    rows.push({
      key: `thought:${option.id}`,
      label: `Thinking: ${option.label}`,
      selected: active === option.id,
      selection: {
        instanceId: saved.instanceId,
        model: selectedModel.slug,
        options: [{ id: reasoning.id, value: option.id }],
      },
    });
  }
  return rows;
}

export function canRecordRawAudioForModel(
  providers: ReadonlyArray<ServerProvider> | null | undefined,
  selection: { readonly instanceId: ProviderInstanceId; readonly model: string } | null | undefined,
  scope?: {
    readonly settings?: VoiceTranscriptionSettings | null | undefined;
    readonly projectId?: ProjectId | null | undefined;
  },
): boolean {
  if (selection == null) return false;
  return (
    modelSupportsNativeAudioInput(providers, selection) ||
    resolveVoiceTranscriptionTarget(scope?.settings, providers, scope?.projectId).available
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
  readonly context: OrchestrationMessageContext | undefined;
  readonly nowIso: string;
  readonly existing?: VoiceMessageTranscripts | undefined;
}): VoiceMessageTranscripts | undefined {
  const voiceAttachments = chatVoiceAttachments(input);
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

/** Whether nothing was sent with the recordings. The composer's chips for them count as nothing. */
export function isVoiceOnlyMessage(
  input: Parameters<typeof splitVoiceMessageSegments>[0],
): boolean {
  const typed = splitVoiceMessageSegments(input)
    .map((segment) => (segment.type === "text" ? segment.text : ""))
    .join("");
  return (
    input.attachments.length > 0 &&
    input.attachments.every(({ id }) => input.voiceTranscripts?.[id] !== undefined) &&
    isAttachmentOnlyBootstrapPrompt(restoreAttachmentOnlyBootstrapPrompt(typed, true))
  );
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

export const TREE_CHAT_VOICE_PLACEHOLDERS = [
  "[Voice recording attached, listen to the attached audio file.]",
  "[Voice message attached, listen to the attached audio file.]",
] as const;

/** Puts a mark in each transcript where the user selected something while speaking. */
export function withSelectionMarks(
  voiceTranscripts: VoiceMessageTranscripts,
  context: OrchestrationMessageContext | undefined,
  style: "numbered" | "excerpt" = "excerpt",
  withholdWebhookTokens = false,
): VoiceMessageTranscripts {
  const selections = liveVoiceSelectionsOf(extractLiveVoiceContext(context)).map((selection) =>
    withholdWebhookTokens
      ? { ...selection, text: withoutWebhookUrlToken(selection.text) }
      : selection,
  );
  if (selections.length === 0) return voiceTranscripts;
  return Object.fromEntries(
    Object.entries(voiceTranscripts).map(([id, entry]) => {
      if (entry.transcript === undefined) return [id, entry];
      const redacted = withholdWebhookTokens
        ? withoutWebhookUrlTokenWithOffsets(entry.transcript, entry.selectionOffsets)
        : { text: entry.transcript, offsets: entry.selectionOffsets };
      return [
        id,
        {
          ...entry,
          transcript: insertSelectionMarks({
            transcript: redacted.text,
            offsets: redacted.offsets,
            selections,
            style,
          }),
        },
      ];
    }),
  );
}

/**
 * Replaces a message's recordings with their words. Spoken words never become a slash command that
 * the server or provider runs; typed ones keep working.
 */
export function rewriteVoiceMessageForNonAudioModel(input: {
  readonly messageId: MessageId;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly voiceTranscripts: VoiceMessageTranscripts;
  /** "numbered" only for a message whose prompt also lists its selections. */
  readonly selectionMarks?: "numbered" | "excerpt";
}): {
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
} {
  const voiceAttachmentIds = new Set(
    chatVoiceAttachments(input).map((attachment) => attachment.id),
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

  const voiceTranscripts: VoiceMessageTranscripts = Object.fromEntries(
    Object.entries(
      withSelectionMarks(input.voiceTranscripts, input.context, input.selectionMarks),
    ).map(([id, entry]) =>
      entry.transcript === undefined
        ? [id, entry]
        : [id, { ...entry, transcript: disarmSlashCommands(entry.transcript) }],
    ),
  );

  if (parseTreeChatVoiceNodeId(input.messageId) !== null) {
    const transcript = [...voiceAttachmentIds]
      .flatMap((id) => voiceTranscripts[id] ?? [])
      .map((entry) => voiceEntryText(entry, "display"))
      .join("\n\n");
    let text = input.text;
    // Quoted cards and typed text come before the server's own placeholder.
    const [start, placeholder] = TREE_CHAT_VOICE_PLACEHOLDERS.map(
      (entry) => [text.lastIndexOf(entry), entry] as const,
    ).reduce((left, right) => (right[0] > left[0] ? right : left));
    if (start >= 0) {
      text = `${text.slice(0, start)}${transcript}${text.slice(start + placeholder.length)}`;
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
    voiceTranscripts,
    mode: "display",
  });
  return {
    text,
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
  | { readonly available: true; readonly modelLabel: string }
  | { readonly available: false; readonly reason: string };

export function resolveServerModelDictationStatus(
  settings: VoiceTranscriptionSettings,
  providers: ReadonlyArray<ServerProvider> | null | undefined,
  projectId?: ProjectId | null,
): ServerModelDictationStatus {
  const target = resolveVoiceTranscriptionTarget(settings, providers, projectId);
  if (!target.available) return target;
  const { name } = target.model;
  return {
    available: true,
    modelLabel: settings.voiceTranscriptionModelSelection ? name : `Default (${name})`,
  };
}

export const NO_VOICE_DETECTED_TRANSCRIPT = "[Voice not detected]" as const;

const SILENT_PCM16_PEAK = 32;
const SILENT_FLOAT32_PEAK = SILENT_PCM16_PEAK / 32_768;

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
