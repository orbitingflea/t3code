import type {
  EnvironmentId,
  MessageId,
  OrchestrationV2TurnItem,
  ThreadId,
  VoiceTranscriptEntry,
} from "@t3tools/contracts";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { MicIcon, RotateCwIcon } from "lucide-react";
import { useState } from "react";

import { InlineAudioPreview } from "../../components/files/InlineAudioPreview";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";
import type { ChatFileAttachment } from "../../types";
import { retryVoiceMessageTranscription } from "./voiceMessageState";

export interface PartitionedUserVoiceAudio {
  readonly visibleAudio: ReadonlyArray<ChatFileAttachment>;
  readonly transcribedAudio: ReadonlyArray<ChatFileAttachment>;
  readonly transcriptByAttachmentId: ReadonlyMap<string, VoiceTranscriptEntry>;
  readonly isAudioOnlyCandidate: boolean;
}

export function partitionUserVoiceAudio(
  userAudio: ReadonlyArray<ChatFileAttachment>,
  turnItem:
    | {
        readonly type: OrchestrationV2TurnItem["type"];
        readonly voiceTranscripts?: ReadonlyArray<VoiceTranscriptEntry> | undefined;
      }
    | undefined,
): PartitionedUserVoiceAudio {
  const voiceTranscripts =
    turnItem?.type === "user_message" ? turnItem.voiceTranscripts : undefined;
  const transcriptByAttachmentId = new Map<string, VoiceTranscriptEntry>();
  for (const entry of voiceTranscripts ?? []) {
    transcriptByAttachmentId.set(entry.attachmentId, entry);
  }
  const visibleAudio: Array<ChatFileAttachment> = [];
  const transcribedAudio: Array<ChatFileAttachment> = [];

  for (const file of userAudio) {
    const entry = transcriptByAttachmentId.get(file.id);
    if (entry?.status === "completed") {
      transcribedAudio.push(file);
    } else {
      visibleAudio.push(file);
    }
  }

  return {
    visibleAudio,
    transcribedAudio,
    transcriptByAttachmentId,
    isAudioOnlyCandidate: visibleAudio.length > 0 && transcribedAudio.length === 0,
  };
}

function VoiceAudioPreview(props: {
  readonly file: ChatFileAttachment;
  readonly variant: "bubble" | "chip";
  readonly environmentId: EnvironmentId | null;
  readonly onFileOpen: (file: ChatFileAttachment) => void;
}) {
  return (
    <InlineAudioPreview
      name={props.file.name}
      voiceDuration={voiceMessageDuration(props.file)}
      variant={props.variant}
      environmentId={props.environmentId ?? undefined}
      resource={
        props.file.downloadable === false
          ? undefined
          : {
              _tag: "attachment",
              attachmentId: props.file.id,
              fileName: props.file.name,
              mimeType: props.file.mimeType,
              disposition: "inline",
            }
      }
      onOpen={props.file.downloadable === false ? undefined : () => props.onFileOpen(props.file)}
    />
  );
}

export function VoiceMessageAudioList(props: {
  readonly files: ReadonlyArray<ChatFileAttachment>;
  readonly transcriptByAttachmentId: ReadonlyMap<string, VoiceTranscriptEntry>;
  readonly audioOnly: boolean;
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
  readonly messageId: MessageId;
  readonly onFileOpen: (file: ChatFileAttachment) => void;
}) {
  const [retryingIds, setRetryingIds] = useState<ReadonlySet<string>>(() => new Set());
  if (props.files.length === 0) return null;

  const handleRetry = (file: ChatFileAttachment) => {
    if (props.environmentId === null || props.threadId === null) return;
    if (retryingIds.has(file.id)) return;
    setRetryingIds((current) => new Set(current).add(file.id));
    void retryVoiceMessageTranscription(props.environmentId, {
      threadId: props.threadId,
      messageId: props.messageId,
      attachmentId: file.id,
    })
      .catch(() => {})
      .finally(() => {
        setRetryingIds((current) => {
          const next = new Set(current);
          next.delete(file.id);
          return next;
        });
      });
  };

  return (
    <div className={cn("flex max-w-full flex-col gap-1", !props.audioOnly && "mb-2")}>
      {props.files.map((file) => {
        const entry = props.transcriptByAttachmentId.get(file.id);
        const retrying = retryingIds.has(file.id);
        return (
          <div key={file.id} className="flex max-w-full flex-col gap-1">
            <VoiceAudioPreview
              file={file}
              variant={props.audioOnly ? "bubble" : "chip"}
              environmentId={props.environmentId}
              onFileOpen={props.onFileOpen}
            />
            {entry?.status === "pending" ? (
              <span
                data-voice-transcript-status="pending"
                className="px-1 text-2xs leading-tight text-muted-foreground"
              >
                Transcribing…
              </span>
            ) : entry?.status === "failed" ? (
              <div
                data-voice-transcript-status="failed"
                className="flex flex-wrap items-center gap-2 px-1 text-2xs leading-tight text-muted-foreground"
              >
                {entry.error ? (
                  <Tooltip>
                    <TooltipTrigger render={<span />}>Transcription failed</TooltipTrigger>
                    <TooltipPopup>{entry.error}</TooltipPopup>
                  </Tooltip>
                ) : (
                  <span>Transcription failed</span>
                )}
                {props.environmentId !== null && props.threadId !== null ? (
                  <button
                    type="button"
                    disabled={retrying}
                    onClick={() => handleRetry(file)}
                    className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-2xs font-medium text-foreground/80 transition-colors hover:bg-muted hover:text-foreground disabled:cursor-default disabled:opacity-50"
                  >
                    <RotateCwIcon className={cn("size-3", retrying && "animate-spin")} />
                    <span>{retrying ? "Retrying…" : "Retry"}</span>
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

export function VoiceMessageTranscribedIndicator(props: {
  readonly files: ReadonlyArray<ChatFileAttachment>;
  readonly environmentId: EnvironmentId | null;
  readonly onFileOpen: (file: ChatFileAttachment) => void;
}) {
  const [showAudio, setShowAudio] = useState(false);
  if (props.files.length === 0) return null;

  return (
    <div className="mt-1.5 flex max-w-full flex-col gap-1.5" data-voice-transcript-badge="true">
      <div className="flex items-center justify-end">
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-expanded={showAudio}
                aria-label={
                  showAudio ? "Hide original voice recording" : "Play original voice recording"
                }
                onClick={() => setShowAudio((open) => !open)}
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1 rounded-full px-1.5 py-0.5 text-2xs text-muted-foreground transition-colors hover:bg-background/60 hover:text-foreground",
                  showAudio && "bg-background/70 text-foreground",
                )}
              />
            }
          >
            <MicIcon className="size-3 shrink-0" aria-hidden="true" />
          </TooltipTrigger>
          <TooltipPopup>Transcribed from voice. Click to play original audio.</TooltipPopup>
        </Tooltip>
      </div>
      {showAudio ? (
        <div className="flex max-w-full flex-col gap-1" data-voice-original-audio="true">
          {props.files.map((file) => (
            <VoiceAudioPreview
              key={file.id}
              file={file}
              variant="chip"
              environmentId={props.environmentId}
              onFileOpen={props.onFileOpen}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}
