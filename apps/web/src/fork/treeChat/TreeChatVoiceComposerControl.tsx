import { useAtomValue } from "@effect/atom-react";
import { voiceInputBlocksSubmission } from "@t3tools/client-runtime/voice-input";
import {
  type EnvironmentId,
  type ScopedThreadRef,
  type TreeChatVoiceAttachment,
} from "@t3tools/contracts";
import { SendHorizontal } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
} from "react";

import {
  ComposerDictationLevel,
  ComposerSpeechControls,
} from "../../components/chat/ComposerSpeechButton";
import { VoiceInputSetup } from "../../components/chat/VoiceInputSetup";
import { recordingFile } from "../../components/files/voiceWaveform";
import { Button } from "../../components/ui/button";
import type { ComposerFileAttachment } from "../../composerDraftStore";
import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  releaseAttachmentUpload,
  startAttachmentUpload,
} from "../../lib/attachmentUploadQueue";
import { cn, randomUUID } from "../../lib/utils";
import { useEnvironmentSpeechInput } from "../../speech/useEnvironmentSpeechInput";
import { useQuietThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";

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

export interface TreeChatComposerVoiceConfig {
  readonly threadRef: ScopedThreadRef;
  readonly ownerKey: string;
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

function TreeChatPlainComposerFields({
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
  submitting,
  onDraftChange,
  onFocusTextarea,
  onClose,
  onSubmitText,
  voiceBusy,
  voiceControl,
}: TreeChatComposerFieldsProps & {
  readonly voiceBusy: boolean;
  readonly voiceControl: ReactNode;
}) {
  const submitDisabled = submitting || voiceBusy || draft.trim().length === 0;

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
      if (!submitDisabled) {
        void onSubmitText();
      }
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
            disabled={submitDisabled}
            onClick={() => void onSubmitText()}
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
  textareaRef,
  voice,
  ...rest
}: TreeChatComposerFieldsProps & {
  readonly voice: TreeChatComposerVoiceConfig;
}) {
  const latest = useRef({
    draft: rest.draft,
    onDraftChange: rest.onDraftChange,
    environmentId: voice.threadRef.environmentId,
    onSubmitVoice: voice.onSubmitVoice,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed composer callbacks to the asynchronous speech controller
  useEffect(() => {
    latest.current = {
      draft: rest.draft,
      onDraftChange: rest.onDraftChange,
      environmentId: voice.threadRef.environmentId,
      onSubmitVoice: voice.onSubmitVoice,
    };
  });

  const threadShell = useQuietThreadShell(voice.threadRef);
  const providers = useAtomValue(
    serverEnvironment.providersValueAtom(voice.threadRef.environmentId),
  );
  const providerInstanceId =
    threadShell?.modelSelection.instanceId ?? threadShell?.providerInstanceId ?? null;
  const selectedModel = threadShell?.modelSelection.model ?? null;
  const acceptsAudio =
    providerInstanceId !== null &&
    selectedModel !== null &&
    providers?.some(
      (provider) =>
        provider.instanceId === providerInstanceId &&
        provider.models.some(
          (model) => model.slug === selectedModel && model.supportsAudioInput === true,
        ),
    ) === true;
  const disabled = rest.submitting;

  const speech = useEnvironmentSpeechInput({
    environmentId: voice.threadRef.environmentId,
    acceptsAudio,
    ownerKey: voice.ownerKey,
    disabled,
    offerSetup: false,
    readsActivity: false,
    readDraft: () => {
      const field = textareaRef.current;
      const cursor = field?.selectionStart ?? latest.current.draft.length;
      return {
        text: field?.value ?? latest.current.draft,
        selection: { start: cursor, end: field?.selectionEnd ?? cursor },
      };
    },
    commitDraft: (text, selection) => {
      latest.current.onDraftChange(text);
      window.requestAnimationFrame(() => {
        const field = textareaRef.current;
        if (!field || !field.isConnected) return;
        field.focus({ preventScroll: true });
        field.setSelectionRange(selection.start, selection.end);
      });
    },
    attachAudio: async (wav, signal) => {
      await submitTreeVoiceRecording(latest.current.environmentId, wav, signal, (attachment) =>
        latest.current.onSubmitVoice(attachment),
      );
    },
  });

  const phase = speech.state.phase;
  const showLevel =
    phase === "recording" || phase === "transcribing" || phase === "post-processing";
  const voiceControl =
    !speech.available && phase === "idle" ? null : (
      <div className="flex items-center gap-1.5" data-slot="tree-chat-voice-controls">
        {showLevel ? (
          <div className="w-16">
            <ComposerDictationLevel ownerKey={voice.ownerKey} live={phase === "recording"} />
          </div>
        ) : null}
        <ComposerSpeechControls
          size="compact"
          state={speech.state}
          shortcutLabel={null}
          disabled={disabled}
          onStart={() => void speech.start()}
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
    <TreeChatPlainComposerFields
      {...rest}
      onClose={() => {
        speech.cancel();
        rest.onClose();
      }}
      textareaRef={textareaRef}
      voiceBusy={voiceInputBlocksSubmission(speech.state)}
      voiceControl={voiceControl}
    />
  );
}

export function TreeChatComposerFields({
  textareaRef,
  voice,
  ...rest
}: TreeChatComposerFieldsProps) {
  if (voice !== undefined) {
    return <TreeChatVoiceComposerFields {...rest} textareaRef={textareaRef} voice={voice} />;
  }
  return (
    <TreeChatPlainComposerFields
      {...rest}
      textareaRef={textareaRef}
      voiceBusy={false}
      voiceControl={null}
    />
  );
}
