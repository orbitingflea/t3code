import type { EnvironmentId, TreeChatVoiceAttachment } from "@t3tools/contracts";
import { useEffect, useRef, useState, type RefObject } from "react";

import {
  ComposerDictationLevel,
  ComposerSpeechControls,
} from "../../components/chat/ComposerSpeechButton";
import { VoiceInputSetup } from "../../components/chat/VoiceInputSetup";
import { recordingFile } from "../../components/files/voiceWaveform";
import type { ComposerFileAttachment } from "../../composerDraftStore";
import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  releaseAttachmentUpload,
  startAttachmentUpload,
} from "../../lib/attachmentUploadQueue";
import { randomUUID } from "../../lib/utils";
import { useEnvironmentSpeechInput } from "../../speech/useEnvironmentSpeechInput";

async function uploadTreeVoiceRecording(
  environmentId: EnvironmentId,
  wav: Uint8Array<ArrayBuffer>,
): Promise<{ readonly localId: string; readonly voice: TreeChatVoiceAttachment }> {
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
  startAttachmentUpload({ environmentId, image: attachment });
  await awaitAttachmentUploads([localId]);
  const uploaded = getUploadedAttachments({ environmentId, images: [attachment] });
  const first = uploaded?.[0];
  if (first?.type !== "file") {
    releaseAttachmentUpload(localId);
    throw new Error("Could not upload voice recording.");
  }
  return {
    localId,
    voice: {
      attachmentId: first.id,
      fileName: first.name,
      mimeType: first.mimeType,
      sizeBytes: first.sizeBytes,
    },
  };
}

export function TreeChatVoiceComposerControl(props: {
  readonly environmentId: EnvironmentId;
  readonly ownerKey: string;
  readonly text: string;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly onTextChange: (text: string) => void;
  readonly onSubmitVoice: (voice: TreeChatVoiceAttachment) => Promise<boolean>;
  readonly disabled?: boolean | undefined;
}) {
  const [uploading, setUploading] = useState(false);
  const latest = useRef(props);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed composer callbacks to the asynchronous speech controller
  useEffect(() => {
    latest.current = props;
  });

  const speech = useEnvironmentSpeechInput({
    environmentId: props.environmentId,
    ownerKey: props.ownerKey,
    disabled: props.disabled || uploading,
    offerSetup: false,
    readsActivity: false,
    readDraft: () => {
      const field = latest.current.textareaRef.current;
      const cursor = field?.selectionStart ?? latest.current.text.length;
      return {
        text: field?.value ?? latest.current.text,
        selection: { start: cursor, end: field?.selectionEnd ?? cursor },
      };
    },
    commitDraft: (text, selection) => {
      latest.current.onTextChange(text);
      window.requestAnimationFrame(() => {
        const field = latest.current.textareaRef.current;
        if (!field || !field.isConnected) return;
        field.focus({ preventScroll: true });
        field.setSelectionRange(selection.start, selection.end);
      });
    },
    attachAudio: async (wav) => {
      setUploading(true);
      const { localId, voice } = await uploadTreeVoiceRecording(
        latest.current.environmentId,
        wav,
      ).catch((error: unknown) => {
        setUploading(false);
        throw error;
      });
      const ok = await latest.current.onSubmitVoice(voice);
      setUploading(false);
      if (!ok) {
        releaseAttachmentUpload(localId);
        throw new Error("Could not send voice message.");
      }
    },
  });

  const phase = speech.state.phase;
  const showLevel =
    phase === "recording" || phase === "transcribing" || phase === "post-processing";

  if (!speech.available && phase === "idle") {
    return null;
  }

  return (
    <div className="flex items-center gap-1.5" data-slot="tree-chat-voice-controls">
      {showLevel ? (
        <div className="w-16">
          <ComposerDictationLevel ownerKey={props.ownerKey} live={phase === "recording"} />
        </div>
      ) : null}
      <ComposerSpeechControls
        size="compact"
        state={speech.state}
        shortcutLabel={null}
        disabled={props.disabled || uploading}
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
}
