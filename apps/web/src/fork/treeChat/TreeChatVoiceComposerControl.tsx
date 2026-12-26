import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  voiceInputBlocksSubmission,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";
import {
  type TreeChatCreateThreadInput,
  TreeChatError,
  type TreeChatVoiceAttachment,
  type TreeNodeId,
} from "@t3tools/contracts/fork/treeChat";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { canRecordRawAudioForModel } from "@t3tools/shared/fork/voiceTranscription";
import { useNavigate } from "@tanstack/react-router";
import * as Exit from "effect/Exit";
import { SendHorizontal } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  use,
  useState,
} from "react";

import { HiddenThreadContext } from "../../components/chat/backgroundThread";
import {
  ComposerDictationLevel,
  ComposerSpeechControls,
} from "../../components/chat/ComposerSpeechButton";
import { VoiceInputSetup } from "../../components/chat/VoiceInputSetup";
import { recordingFile } from "../../components/files/voiceWaveform";
import { Button } from "../../components/ui/button";
import { useComposerDraftStore, type ComposerFileAttachment } from "../../composerDraftStore";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  releaseAttachmentUpload,
  startAttachmentUpload,
} from "../../lib/attachmentUploadQueue";
import { readPendingWorkspaceDefault } from "../../lib/draftWorkspaceDefaults";
import { cn, randomUUID } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { useEnvironmentSpeechInput } from "../../speech/useEnvironmentSpeechInput";
import { readThreadShell, useProject, useQuietThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { buildDraftThreadRouteParams, buildThreadRouteParams } from "../../threadRoutes";
import {
  buildForkDraftCreateThread,
  draftCreatesWorktreeAtom,
  findLocalDraftThreadId,
  getForkDraftCreateBlockReason,
  resolveForkComposerSendConfig,
  resolveForkProviderModelSelection,
  resolveForkWorkspaceProviders,
} from "../draftThreadSend";
import { clampTreeChatQuote } from "./TreeChatSelectionToolbar";
import { postTreeChatUserNode } from "./treeChatState";
import {
  clearTreeChatComposerIfUnchanged,
  patchTreeChatViewState,
  readTreeChatViewState,
  treeChatPendingSubmissions,
  type TreeChatCapturedSubmission,
  type TreeChatSubmissionTarget,
  updateTreeChatViewDraft,
} from "./treeChatViewStore";

// field-sizing: content ignores `rows`, so callers pair this with a min-h-[Nlh] floor;
// round(up, 6lh, 1px) avoids fractional-pixel 1px scrollbars at exactly 6 lines.
const TREE_CHAT_COMPOSER_TEXTAREA_CLASS =
  "field-sizing-content block max-h-[round(up,6lh,1px)] w-full resize-none overflow-y-auto overscroll-contain touch-pan-y bg-transparent font-(family-name:--font-composer,var(--font-sans)) text-(length:--font-size-prompt,var(--text-sm)) leading-relaxed text-foreground outline-none wrap-anywhere placeholder:text-placeholder max-sm:pointer-coarse:text-(length:--font-size-prompt-touch)";

function isImeComposingKeyEvent(event: ReactKeyboardEvent): boolean {
  return (
    event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.key === "Process"
  );
}

async function submitTreeVoiceRecording(
  environmentId: EnvironmentId,
  wav: Uint8Array<ArrayBuffer>,
  signal: AbortSignal,
  onSubmitVoice: (voice: TreeChatVoiceAttachment) => Promise<boolean>,
): Promise<void> {
  if (signal.aborted) return;
  const file = recordingFile(wav);
  const localId = `tree-voice-${randomUUID()}`;
  const attachment: ComposerFileAttachment = {
    type: "file",
    id: localId,
    name: file.name,
    mimeType: file.type || "audio/wav",
    sizeBytes: file.size,
    file,
  };
  const abortUpload = () => releaseAttachmentUpload(localId);
  signal.addEventListener("abort", abortUpload, { once: true });
  startAttachmentUpload({ environmentId, image: attachment });
  try {
    await awaitAttachmentUploads([localId]);
    signal.removeEventListener("abort", abortUpload);
    if (signal.aborted) return;
    const uploaded = getUploadedAttachments({ environmentId, images: [attachment] });
    const first = uploaded?.[0];
    if (first?.type !== "file") {
      throw new Error("Could not upload voice recording.");
    }
    const ok = await onSubmitVoice({
      attachmentId: first.id,
      fileName: first.name,
      mimeType: first.mimeType,
      sizeBytes: first.sizeBytes,
    });
    if (!ok) {
      throw new Error("Could not send voice message.");
    }
  } finally {
    signal.removeEventListener("abort", abortUpload);
    releaseAttachmentUpload(localId);
  }
}

const treeChatOwnerKey = (scopeKey: string, target: TreeChatSubmissionTarget) =>
  target.kind === "reply"
    ? `tree-chat-reply:${scopeKey}:${target.nodeId}`
    : `tree-chat-root:${scopeKey}`;

function clearPendingSubmission(key: string, clientRequestId: string | undefined): void {
  if (clientRequestId && treeChatPendingSubmissions.get(key)?.clientRequestId === clientRequestId)
    treeChatPendingSubmissions.delete(key);
}

function readMatchingLocalDraft(
  threadRef: ScopedThreadRef,
  expectedProjectId?: ProjectId | null,
  expectedDraftId?: string,
) {
  const store = useComposerDraftStore.getState();
  const draftId = findLocalDraftThreadId(store.draftThreadsByThreadKey, threadRef);
  const draftThread = draftId ? store.draftThreadsByThreadKey[draftId] : undefined;
  return draftId &&
    draftThread &&
    draftThread.environmentId === threadRef.environmentId &&
    (expectedDraftId === undefined || draftId === expectedDraftId) &&
    (expectedProjectId == null || draftThread.projectId === expectedProjectId)
    ? { store, draftId, draftThread }
    : null;
}

const readThreadProjectId = (threadRef: ScopedThreadRef): ProjectId | null =>
  readThreadShell(threadRef)?.projectId ??
  readMatchingLocalDraft(threadRef)?.draftThread.projectId ??
  null;

function readComposerSnapshot(
  threadRef: ScopedThreadRef,
  scopeKey: string,
  target: TreeChatSubmissionTarget,
  liveDraft?: string,
) {
  const view = readTreeChatViewState(scopeKey);
  const mode = target.kind === "reply" ? view.composerByNodeId[target.nodeId] : null;
  if (target.kind === "reply" && liveDraft === undefined && mode?.kind !== "reply") return null;
  const stored =
    target.kind === "reply" ? (view.draftByNodeId[target.nodeId] ?? "") : view.rootDraft;
  return {
    draft: liveDraft ?? stored,
    quote: mode?.kind === "reply" ? mode.quote : null,
    projectId: readThreadProjectId(threadRef),
  };
}

export function useTreeChatNodeSubmit(input: {
  readonly threadRef: ScopedThreadRef;
  readonly target: TreeChatSubmissionTarget;
  readonly onSubmit: (input: TreeChatUserNodeSubmitInput) => Promise<boolean>;
  readonly onCleared: () => void;
}) {
  const [submitting, setSubmitting] = useState(false);
  const scopeKey = scopedThreadKey(input.threadRef);
  const ownerKey = treeChatOwnerKey(scopeKey, input.target);
  const textKey = `${ownerKey}:text`;

  const run = async (submission: TreeChatCapturedSubmission, voice?: TreeChatVoiceAttachment) => {
    const trimmed = submission.draft.trim();
    if ((trimmed.length === 0 && voice === undefined) || submitting) return false;
    setSubmitting(true);
    const succeeded = await input.onSubmit({
      threadRef: input.threadRef,
      parentIds: input.target.kind === "reply" ? [input.target.nodeId] : [],
      text: trimmed,
      quote: submission.quote,
      ...(voice ? { voice } : {}),
      expectedProjectId: submission.projectId,
      clientRequestId: submission.clientRequestId,
    });
    setSubmitting(false);
    if (succeeded) {
      if (!voice) clearPendingSubmission(textKey, submission.clientRequestId);
      if (clearTreeChatComposerIfUnchanged(scopeKey, input.target, submission)) input.onCleared();
    }
    return succeeded;
  };

  return {
    submitting,
    submitText: (draft: string, quote: string | null) => {
      const projectId = readThreadProjectId(input.threadRef);
      const existing = treeChatPendingSubmissions.get(textKey);
      const submission =
        existing?.draft === draft && existing.quote === quote && existing.projectId === projectId
          ? existing
          : { draft, quote, projectId, clientRequestId: randomUUID() };
      treeChatPendingSubmissions.set(textKey, submission);
      return run(submission);
    },
    submitVoice: (voice: TreeChatVoiceAttachment, submission: TreeChatCapturedSubmission) =>
      run(submission, voice),
    clearPending: () => {
      treeChatPendingSubmissions.delete(textKey);
      treeChatPendingSubmissions.delete(`${ownerKey}:voice`);
    },
  };
}

const movedDraft = { kind: "unavailable", reason: "The draft moved before sending." } as const;

async function resolveTreeDraftCreateThread(
  threadRef: ScopedThreadRef,
  expectedProjectId?: ProjectId | null,
): Promise<
  | { readonly kind: "none" }
  | { readonly kind: "ready"; readonly createThread: TreeChatCreateThreadInput }
  | { readonly kind: "unavailable"; readonly reason: string }
> {
  const existingShell = readThreadShell(threadRef);
  if (existingShell !== null)
    return expectedProjectId != null && existingShell.projectId !== expectedProjectId
      ? movedDraft
      : { kind: "none" };
  const initial = readMatchingLocalDraft(threadRef, expectedProjectId);
  if (initial === null) return expectedProjectId != null ? movedDraft : { kind: "none" };
  const originProjectId = expectedProjectId ?? initial.draftThread.projectId;
  const pendingWorkspace = readPendingWorkspaceDefault(initial.draftId);
  if (pendingWorkspace !== null) {
    const outcome = await pendingWorkspace;
    if (outcome === false || outcome === "moved")
      return { kind: "unavailable", reason: "The draft workspace changed before sending." };
    const promotedShell = readThreadShell(threadRef);
    if (promotedShell !== null)
      return promotedShell.projectId === originProjectId ? { kind: "none" } : movedDraft;
  }
  const current = readMatchingLocalDraft(threadRef, originProjectId, initial.draftId);
  if (current === null) return movedDraft;
  const { store, draftId, draftThread } = current;
  const composerDraft = store.getComposerDraft(draftId);
  const sendConfig = resolveForkComposerSendConfig({
    environmentId: threadRef.environmentId,
    projectId: draftThread.projectId,
    worktreePath: draftThread.worktreePath,
    draft: composerDraft,
    draftSession: draftThread,
    threadStarted: false,
  });
  if (sendConfig === null) {
    return { kind: "unavailable", reason: "No provider is available for this draft thread." };
  }
  return buildForkDraftCreateThread({
    environmentId: threadRef.environmentId,
    projectId: draftThread.projectId,
    title: null,
    draftSession: draftThread,
    sendConfig,
  });
}

export interface TreeChatUserNodeSubmitInput {
  readonly threadRef: ScopedThreadRef;
  readonly parentIds: ReadonlyArray<TreeNodeId>;
  readonly text: string;
  readonly quote: string | null;
  readonly voice?: TreeChatVoiceAttachment | undefined;
  readonly expectedProjectId?: ProjectId | null | undefined;
  readonly clientRequestId?: string | undefined;
}

export async function submitTreeChatUserNode(
  threadRef: ScopedThreadRef,
  input: Omit<TreeChatUserNodeSubmitInput, "threadRef">,
) {
  const resolved = await resolveTreeDraftCreateThread(threadRef, input.expectedProjectId);
  if (resolved.kind === "unavailable") {
    return Exit.fail(new TreeChatError({ code: "invalid_request", message: resolved.reason }));
  }
  const createThread = resolved.kind === "ready" ? resolved.createThread : undefined;
  const clampedQuote = input.quote === null ? null : clampTreeChatQuote(input.quote);
  return postTreeChatUserNode(threadRef.environmentId, {
    threadId: threadRef.threadId,
    parentIds: [...input.parentIds],
    text: input.text,
    ...(clampedQuote === null || clampedQuote.length === 0 ? {} : { quote: clampedQuote }),
    ...(input.voice === undefined ? {} : { voice: input.voice }),
    ...(createThread === undefined ? {} : { createThread }),
    clientRequestId: input.clientRequestId ?? randomUUID(),
  });
}

export type TreeChatVoiceTarget = TreeChatSubmissionTarget;

export interface TreeChatComposerVoiceConfig {
  readonly threadRef: ScopedThreadRef;
  readonly target: TreeChatVoiceTarget;
  readonly visible: boolean;
  readonly onSubmitVoice: (
    voice: TreeChatVoiceAttachment,
    submission: TreeChatCapturedSubmission,
  ) => Promise<boolean>;
}

export interface TreeChatComposerFieldsProps {
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly draft: string;
  readonly rows: number;
  readonly placeholder: string;
  readonly inputSlot: string;
  readonly submitSlot: string;
  readonly submitLabel: string;
  readonly textareaClassName: string;
  readonly footerClassName?: string | undefined;
  readonly showCancel?: boolean | undefined;
  readonly submitting: boolean;
  readonly voice?: TreeChatComposerVoiceConfig | undefined;
  readonly onDraftChange: (text: string) => void;
  readonly onFocusTextarea?: (() => void) | undefined;
  readonly onClose: () => void;
  readonly onSubmitText: () => Promise<boolean>;
}

type TreeChatComposerLayoutProps = Omit<
  TreeChatComposerFieldsProps,
  "submitting" | "voice" | "onSubmitText"
> & {
  readonly onSubmit: (() => void) | null;
  readonly voiceControl: ReactNode;
};

function resolveComposerSubmit(input: {
  readonly submitting: boolean;
  readonly draft: string;
  readonly onSubmitText: () => Promise<boolean>;
  readonly speech?: {
    readonly rawAudio: boolean;
    readonly state: VoiceInputState;
    readonly stop: () => Promise<void>;
    readonly retry: () => Promise<void>;
  };
}): (() => void) | null {
  if (input.submitting) return null;
  if (input.speech !== undefined) {
    const { rawAudio, state, stop, retry } = input.speech;
    if (rawAudio && state.phase === "recording") return () => void stop();
    if (rawAudio && state.phase === "error" && state.retainsRecording) return () => void retry();
    if (voiceInputBlocksSubmission(state)) return null;
  }
  if (input.draft.trim().length === 0) return null;
  const submitText = input.onSubmitText;
  return () => void submitText();
}

function TreeChatComposerLayout({
  textareaRef,
  draft,
  rows,
  placeholder,
  inputSlot,
  submitSlot,
  submitLabel,
  textareaClassName,
  footerClassName,
  showCancel,
  onDraftChange,
  onFocusTextarea,
  onClose,
  onSubmit,
  voiceControl,
}: TreeChatComposerLayoutProps) {
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposingKeyEvent(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !window.matchMedia("(pointer: coarse)").matches
    ) {
      event.preventDefault();
      if (!event.repeat) onSubmit?.();
    }
  };

  return (
    <>
      <textarea
        ref={textareaRef}
        data-slot={inputSlot}
        rows={rows}
        value={draft}
        placeholder={placeholder}
        onFocus={onFocusTextarea}
        onChange={(event) => onDraftChange(event.target.value)}
        onKeyDown={handleKeyDown}
        className={cn(TREE_CHAT_COMPOSER_TEXTAREA_CLASS, textareaClassName)}
      />
      <div className={cn(footerClassName ?? "mt-1.5", "flex items-center justify-between gap-1.5")}>
        {voiceControl ?? <span />}
        <div className="flex items-center gap-1.5">
          {showCancel !== false ? (
            <Button type="button" size="sm" variant="ghost-muted" onClick={onClose}>
              Cancel
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="default"
            data-slot={submitSlot}
            disabled={onSubmit === null}
            onClick={() => onSubmit?.()}
          >
            <SendHorizontal className="size-3.5" />
            <span>{submitLabel}</span>
          </Button>
        </div>
      </div>
    </>
  );
}

function TreeChatVoiceComposerFields({
  voice,
  ...rest
}: TreeChatComposerFieldsProps & {
  readonly voice: TreeChatComposerVoiceConfig;
}) {
  const { textareaRef } = rest;
  const hiddenThread = use(HiddenThreadContext);
  const navigate = useNavigate();
  const threadShell = useQuietThreadShell(voice.threadRef);
  const draftId = useComposerDraftStore((state) =>
    threadShell === null
      ? findLocalDraftThreadId(state.draftThreadsByThreadKey, voice.threadRef)
      : null,
  );
  const draftThread = useComposerDraftStore((state) =>
    draftId === null ? null : (state.draftThreadsByThreadKey[draftId] ?? null),
  );
  const composerDraft = useComposerDraftStore((state) =>
    draftId === null ? null : state.getComposerDraft(draftId),
  );
  const activeProjectId = threadShell?.projectId ?? draftThread?.projectId ?? null;
  const project = useProject(
    activeProjectId === null
      ? null
      : scopeProjectRef(voice.threadRef.environmentId, activeProjectId),
  );
  const rawProviders = useAtomValue(
    serverEnvironment.providersValueAtom(voice.threadRef.environmentId),
  );
  const providers = resolveForkWorkspaceProviders({
    providers: rawProviders,
    workspaceRoot: project?.workspaceRoot,
    worktreePath: threadShell?.worktreePath ?? draftThread?.worktreePath,
  });
  const settings = useEnvironmentSettings(voice.threadRef.environmentId);
  const scopeKey = scopedThreadKey(voice.threadRef);
  const ownerKey = treeChatOwnerKey(scopeKey, voice.target);
  const voiceSubmissionKey = `${ownerKey}:voice`;
  const draftModelSelection =
    threadShell === null && draftThread !== null && providers !== undefined && providers.length > 0
      ? resolveForkProviderModelSelection({
          providers,
          settings,
          projectId: activeProjectId,
          project: project ?? undefined,
          draftModelState: composerDraft,
          threadStarted: false,
        }).modelSelection
      : null;
  const providerInstanceId =
    threadShell?.modelSelection.instanceId ??
    threadShell?.providerInstanceId ??
    draftModelSelection?.instanceId ??
    null;
  const selectedModel = threadShell?.modelSelection.model ?? draftModelSelection?.model ?? null;
  const acceptsAudio =
    providerInstanceId !== null &&
    selectedModel !== null &&
    canRecordRawAudioForModel(
      providers,
      {
        instanceId: providerInstanceId,
        model: selectedModel,
      },
      { settings, projectId: activeProjectId },
    );
  const createsWorktree = useAtomValue(draftCreatesWorktreeAtom(draftThread));
  const draftCreateBlocked = getForkDraftCreateBlockReason(draftThread, createsWorktree) !== null;
  const controlDisabled = rest.submitting || draftCreateBlocked;
  const { target, threadRef } = voice;

  const submitVoice = useStableCallback(
    (attachment: TreeChatVoiceAttachment, submission: TreeChatCapturedSubmission) =>
      voice.onSubmitVoice(attachment, submission),
  );
  const readLiveVoiceSnapshot = useStableCallback(() =>
    readComposerSnapshot(threadRef, scopeKey, target, textareaRef.current?.value ?? rest.draft)!,
  );
  const runPendingVoice = async (
    wav: Uint8Array<ArrayBuffer>,
    signal: AbortSignal,
    readFallback: () => Omit<TreeChatCapturedSubmission, "clientRequestId"> | null,
    send: TreeChatComposerVoiceConfig["onSubmitVoice"],
  ) => {
    let submission = treeChatPendingSubmissions.get(voiceSubmissionKey);
    if (submission === undefined) {
      const snapshot = readFallback();
      if (snapshot === null) throw new Error("This draft is no longer available.");
      submission = { ...snapshot, clientRequestId: randomUUID() };
      treeChatPendingSubmissions.set(voiceSubmissionKey, submission);
    }
    await submitTreeVoiceRecording(threadRef.environmentId, wav, signal, async (attachment) => {
      const ok = await send(attachment, submission);
      if (ok) clearPendingSubmission(voiceSubmissionKey, submission.clientRequestId);
      return ok;
    });
  };
  const readDraft = useStableCallback(() => {
    const field = textareaRef.current;
    const cursor = field?.selectionStart ?? rest.draft.length;
    return {
      text: field?.value ?? rest.draft,
      selection: { start: cursor, end: field?.selectionEnd ?? cursor },
    };
  });
  const commitDraft = useStableCallback(
    (text: string, selection: { readonly start: number; readonly end: number }) => {
      rest.onDraftChange(text);
      window.requestAnimationFrame(() => {
        const field = textareaRef.current;
        if (!field || !field.isConnected) return;
        field.focus({ preventScroll: true });
        field.setSelectionRange(selection.start, selection.end);
      });
    },
  );
  const attachAudio = useStableCallback(
    (wav: Uint8Array<ArrayBuffer>, _addition: unknown, signal: AbortSignal) =>
      runPendingVoice(wav, signal, readLiveVoiceSnapshot, submitVoice),
  );
  const dictationContext =
    target.kind === "reply"
      ? (() => {
          const mode = readTreeChatViewState(scopeKey).composerByNodeId[target.nodeId];
          const replyQuote = mode?.kind === "reply" ? mode.quote : null;
          return {
            threadId: threadRef.threadId,
            treeParentNodeId: target.nodeId,
            ...(replyQuote ? { quotedText: replyQuote } : {}),
          };
        })()
      : undefined;

  const speech = useEnvironmentSpeechInput({
    environmentId: threadRef.environmentId,
    projectId: activeProjectId,
    dictationContext,
    acceptsAudio,
    retryFailedAudio: true,
    ownerKey,
    label: threadShell?.title ?? (draftThread !== null ? "New thread" : null),
    presented: voice.visible && !hiddenThread,
    disabled: draftCreateBlocked,
    offerSetup: false,
    readsActivity: false,
    persistentDraft: {
      readStoredText: () => {
        const view = readTreeChatViewState(scopeKey);
        if (target.kind === "reply") {
          return view.composerByNodeId[target.nodeId]?.kind === "reply"
            ? (view.draftByNodeId[target.nodeId] ?? "")
            : null;
        }
        return view.rootDraft;
      },
      commitStoredText: (text) => {
        if (target.kind === "reply") {
          if (readTreeChatViewState(scopeKey).composerByNodeId[target.nodeId]?.kind !== "reply") {
            return;
          }
          updateTreeChatViewDraft(scopeKey, target.nodeId, text);
          return;
        }
        patchTreeChatViewState(scopeKey, { rootDraft: text });
      },
      attachStoredAudio: (wav, signal) =>
        runPendingVoice(
          wav,
          signal,
          () => readComposerSnapshot(threadRef, scopeKey, target),
          async (attachment, submission) => {
            const outcome = await submitTreeChatUserNode(threadRef, {
              parentIds: target.kind === "reply" ? [target.nodeId] : [],
              text: submission.draft.trim(),
              quote: submission.quote,
              voice: attachment,
              expectedProjectId: submission.projectId,
              clientRequestId: submission.clientRequestId,
            });
            if (outcome._tag !== "Success") return false;
            clearTreeChatComposerIfUnchanged(scopeKey, target, submission);
            return true;
          },
        ),
      open: () => {
        if (target.kind === "root") {
          patchTreeChatViewState(scopeKey, { rootComposerOpen: true });
        }
        useRightPanelStore.getState().open(threadRef, "tree-chat");
        if (readThreadShell(threadRef) === null) {
          const currentDraftId = findLocalDraftThreadId(
            useComposerDraftStore.getState().draftThreadsByThreadKey,
            threadRef,
          );
          if (currentDraftId !== null) {
            void navigate({
              to: "/draft/$draftId",
              params: buildDraftThreadRouteParams(currentDraftId),
            });
            return;
          }
        }
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        });
      },
    },
    readDraft,
    commitDraft,
    attachAudio,
  });

  const startOrRetrySpeech = () => {
    const existing =
      speech.state.phase === "error" && speech.state.retainsRecording
        ? treeChatPendingSubmissions.get(voiceSubmissionKey)
        : null;
    const projectId = existing ? readThreadProjectId(threadRef) : null;
    if (!existing) treeChatPendingSubmissions.delete(voiceSubmissionKey);
    else if (existing.projectId !== projectId) {
      treeChatPendingSubmissions.set(voiceSubmissionKey, {
        ...existing,
        projectId,
        clientRequestId: randomUUID(),
      });
    }
    return speech.start();
  };

  const phase = speech.state.phase;
  const showLevel =
    phase === "recording" || phase === "transcribing" || phase === "post-processing";
  const voiceControl =
    !speech.available && phase === "idle" ? null : (
      <div className="flex items-center gap-1.5" data-slot="tree-chat-voice-controls">
        {showLevel ? (
          <div className="w-16">
            <ComposerDictationLevel ownerKey={ownerKey} live={phase === "recording"} />
          </div>
        ) : null}
        <ComposerSpeechControls
          size="compact"
          state={speech.state}
          rawAudio={speech.rawAudio}
          recordingAction={speech.rawAudio ? "cancel" : "stop"}
          shortcutLabel={null}
          disabled={controlDisabled}
          onStart={() => {
            textareaRef.current?.focus({ preventScroll: true });
            void startOrRetrySpeech();
          }}
          onPrewarm={speech.prewarm}
          onStop={() => void speech.stop()}
          onCancel={() => {
            treeChatPendingSubmissions.delete(voiceSubmissionKey);
            speech.cancel();
          }}
          onSkipPostProcessing={speech.skipPostProcessing}
        />
        <VoiceInputSetup
          environmentId={speech.transcriptionEnvironmentId}
          open={speech.setup.open}
          step={speech.setup.step}
          status={speech.status}
          model={speech.setup.model}
          language={speech.setup.language}
          downloading={speech.setup.downloading}
          error={speech.setup.error}
          onOpenChange={speech.setup.setOpen}
          onRetryCatalog={speech.setup.retryCatalog}
          onDownload={() => void speech.setup.download()}
          onCancelDownload={() => void speech.setup.cancelDownload()}
          onStartRecording={() => void speech.setup.startRecording()}
        />
      </div>
    );

  return (
    <TreeChatComposerLayout
      {...rest}
      onClose={() => {
        treeChatPendingSubmissions.delete(voiceSubmissionKey);
        speech.cancel();
        rest.onClose();
      }}
      onSubmit={resolveComposerSubmit({
        ...rest,
        onSubmitText: async () => {
          const dismissError = speech.bindError();
          const pendingId = dismissError
            ? treeChatPendingSubmissions.get(voiceSubmissionKey)?.clientRequestId
            : undefined;
          const ok = await rest.onSubmitText();
          if (ok && dismissError?.()) clearPendingSubmission(voiceSubmissionKey, pendingId);
          return ok;
        },
        speech: {
          ...speech,
          retry: startOrRetrySpeech,
          stop: () => {
            treeChatPendingSubmissions.set(voiceSubmissionKey, {
              ...readLiveVoiceSnapshot(),
              clientRequestId: randomUUID(),
            });
            return speech.stop();
          },
        },
      })}
      voiceControl={voiceControl}
    />
  );
}

export function TreeChatComposerFields(props: TreeChatComposerFieldsProps) {
  if (props.voice !== undefined) {
    return <TreeChatVoiceComposerFields {...props} voice={props.voice} />;
  }
  return (
    <TreeChatComposerLayout
      {...props}
      onSubmit={resolveComposerSubmit(props)}
      voiceControl={null}
    />
  );
}
