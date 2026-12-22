import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  voiceInputBlocksSubmission,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";
import {
  type EnvironmentId,
  type ScopedThreadRef,
  type TreeChatVoiceAttachment,
  type TreeNodeId,
} from "@t3tools/contracts";
import { canRecordRawAudioForModel } from "@t3tools/shared/fork/voiceTranscription";
import { useNavigate } from "@tanstack/react-router";
import { SendHorizontal } from "lucide-react";
import { type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from "react";

import {
  ComposerDictationLevel,
  ComposerSpeechControls,
} from "../../components/chat/ComposerSpeechButton";
import { VoiceInputSetup } from "../../components/chat/VoiceInputSetup";
import { recordingFile } from "../../components/files/voiceWaveform";
import { Button } from "../../components/ui/button";
import type { ComposerFileAttachment } from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  releaseAttachmentUpload,
  startAttachmentUpload,
} from "../../lib/attachmentUploadQueue";
import { cn, randomUUID } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { useEnvironmentSpeechInput } from "../../speech/useEnvironmentSpeechInput";
import { useQuietThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { buildThreadRouteParams } from "../../threadRoutes";
import { clampTreeChatQuote } from "./TreeChatSelectionToolbar";
import { postTreeChatUserNode } from "./treeChatState";
import {
  closeTreeChatComposer,
  patchTreeChatViewState,
  readTreeChatViewState,
  updateTreeChatViewDraft,
  updateTreeChatViewRootDraft,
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

function isCoarsePointerDevice(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches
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

export function submitTreeChatUserNode(
  threadRef: ScopedThreadRef,
  input: {
    readonly parentIds: ReadonlyArray<TreeNodeId>;
    readonly text: string;
    readonly quote: string | null;
    readonly voice?: TreeChatVoiceAttachment | undefined;
  },
) {
  const clampedQuote = input.quote === null ? null : clampTreeChatQuote(input.quote);
  return postTreeChatUserNode(threadRef.environmentId, {
    threadId: threadRef.threadId,
    parentIds: [...input.parentIds],
    text: input.text,
    ...(clampedQuote === null || clampedQuote.length === 0 ? {} : { quote: clampedQuote }),
    ...(input.voice === undefined ? {} : { voice: input.voice }),
    clientRequestId: randomUUID(),
  });
}

export type TreeChatVoiceTarget =
  | { readonly kind: "reply"; readonly nodeId: TreeNodeId }
  | { readonly kind: "root" };

export interface TreeChatComposerVoiceConfig {
  readonly threadRef: ScopedThreadRef;
  readonly target: TreeChatVoiceTarget;
  readonly visible: boolean;
  readonly onSubmitVoice: (voice: TreeChatVoiceAttachment) => Promise<boolean>;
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
  };
}): (() => void) | null {
  if (input.submitting) return null;
  if (input.speech !== undefined) {
    if (input.speech.rawAudio && input.speech.state.phase === "recording") {
      const stop = input.speech.stop;
      return () => void stop();
    }
    if (voiceInputBlocksSubmission(input.speech.state)) return null;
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
    if (event.key === "Enter" && !event.shiftKey && !isCoarsePointerDevice()) {
      event.preventDefault();
      onSubmit?.();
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
  const navigate = useNavigate();
  const threadShell = useQuietThreadShell(voice.threadRef);
  const providers = useAtomValue(
    serverEnvironment.providersValueAtom(voice.threadRef.environmentId),
  );
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(voice.threadRef.environmentId));
  const scopeKey = scopedThreadKey(voice.threadRef);
  const ownerKey =
    voice.target.kind === "reply"
      ? `tree-chat-reply:${scopeKey}:${voice.target.nodeId}`
      : `tree-chat-root:${scopeKey}`;
  const providerInstanceId =
    threadShell?.modelSelection.instanceId ?? threadShell?.providerInstanceId ?? null;
  const selectedModel = threadShell?.modelSelection.model ?? null;
  const acceptsAudio =
    providerInstanceId !== null &&
    selectedModel !== null &&
    canRecordRawAudioForModel(
      providers,
      {
        instanceId: providerInstanceId,
        model: selectedModel,
      },
      { settings, projectId: threadShell?.projectId ?? null },
    );
  const disabled = rest.submitting;

  const submitVoice = useStableCallback((attachment: TreeChatVoiceAttachment) =>
    voice.onSubmitVoice(attachment),
  );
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
    async (wav: Uint8Array<ArrayBuffer>, signal: AbortSignal) => {
      await submitTreeVoiceRecording(voice.threadRef.environmentId, wav, signal, submitVoice);
    },
  );
  const { target, threadRef } = voice;
  const replyQuote =
    target.kind === "reply"
      ? (() => {
          const mode = readTreeChatViewState(scopeKey).composerByNodeId[target.nodeId];
          return mode?.kind === "reply" ? mode.quote : null;
        })()
      : null;

  const speech = useEnvironmentSpeechInput({
    environmentId: threadRef.environmentId,
    projectId: threadShell?.projectId ?? null,
    dictationContext: {
      threadId: threadRef.threadId,
      ...(threadShell?.projectId ? { projectId: threadShell.projectId } : {}),
      ...(target.kind === "reply" ? { treeParentNodeId: target.nodeId } : {}),
      ...(replyQuote ? { quotedText: replyQuote } : {}),
    },
    acceptsAudio,
    ownerKey,
    label: threadShell?.title ?? null,
    presented: voice.visible,
    disabled,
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
        updateTreeChatViewRootDraft(scopeKey, text);
      },
      attachStoredAudio: (wav, signal) =>
        submitTreeVoiceRecording(threadRef.environmentId, wav, signal, async (attachment) => {
          const view = readTreeChatViewState(scopeKey);
          if (target.kind === "reply") {
            const mode = view.composerByNodeId[target.nodeId];
            if (mode?.kind !== "reply") return false;
            const outcome = await submitTreeChatUserNode(threadRef, {
              parentIds: [target.nodeId],
              text: (view.draftByNodeId[target.nodeId] ?? "").trim(),
              quote: mode.quote,
              voice: attachment,
            });
            if (outcome._tag !== "Success") return false;
            closeTreeChatComposer(scopeKey, target.nodeId);
            return true;
          }
          const outcome = await submitTreeChatUserNode(threadRef, {
            parentIds: [],
            text: view.rootDraft.trim(),
            quote: null,
            voice: attachment,
          });
          if (outcome._tag !== "Success") return false;
          patchTreeChatViewState(scopeKey, { rootComposerOpen: false, rootDraft: "" });
          return true;
        }),
      open: () => {
        if (target.kind === "root") {
          patchTreeChatViewState(scopeKey, { rootComposerOpen: true });
        }
        useRightPanelStore.getState().open(threadRef, "tree-chat");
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
          disabled={disabled}
          onStart={() => {
            textareaRef.current?.focus({ preventScroll: true });
            void speech.start();
          }}
          onPrewarm={speech.prewarm}
          onStop={() => void speech.stop()}
          onCancel={speech.cancel}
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
        speech.cancel();
        rest.onClose();
      }}
      onSubmit={resolveComposerSubmit({ ...rest, speech })}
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
