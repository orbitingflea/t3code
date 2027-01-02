import { trimVoiceTextSegment } from "@t3tools/client-runtime/fork/chat-voice-transcription";
import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type {
  VoiceMessageTranscriptEntry,
  VoiceMessageTranscripts,
} from "@t3tools/contracts/fork/voiceTranscription";
import { splitVoiceMessageSegments } from "@t3tools/shared/fork/voiceTranscription";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { AudioLinesIcon, RotateCwIcon, TriangleAlertIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { InlineAudioPreview } from "~/components/files/InlineAudioPreview";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Spinner } from "~/components/ui/spinner";
import { toastManager } from "~/components/ui/toast";
import type { ChatFileAttachment } from "~/types";
import { retryChatVoiceTranscription } from "./chatVoiceTranscriptionState";

function voiceAttachmentResource(file: ChatFileAttachment | undefined) {
  if (!file || file.downloadable === false) return undefined;
  return {
    _tag: "attachment" as const,
    attachmentId: file.id,
    fileName: file.name,
    mimeType: file.mimeType,
    disposition: "inline" as const,
  };
}

function VoiceTranscriptStatusLine(props: {
  readonly status: "pending" | "failed";
  readonly action?: ReactNode;
}) {
  if (props.status === "failed") {
    return (
      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        <TriangleAlertIcon className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
        <span>Transcription failed</span>
        {props.action}
      </div>
    );
  }
  return (
    <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
      <Spinner className="size-3" />
      <span>Transcribing…</span>
    </div>
  );
}

export function VoiceTranscriptSegment(props: {
  readonly attachmentId: string;
  readonly entry: VoiceMessageTranscriptEntry;
  readonly file: ChatFileAttachment | undefined;
  readonly environmentId: EnvironmentId;
  readonly bubbleVariant: boolean;
  readonly onRetry?: (() => Promise<boolean>) | undefined;
  readonly onFileOpen?: ((file: ChatFileAttachment) => void) | undefined;
  readonly renderText: (text: string) => ReactNode;
}) {
  const [showAudio, setShowAudio] = useState(false);
  const [retrying, setRetrying] = useState(false);

  const file = props.file;
  const resource = voiceAttachmentResource(file);
  const hasPlayableAudio =
    file !== undefined && (resource !== undefined || file.previewUrl !== undefined);
  const isCompleted = props.entry.status === "completed";
  const isFailed = props.entry.status === "failed";
  const playerOpen = !isCompleted || showAudio;

  const handleRetry = async () => {
    if (!props.onRetry || retrying) return;
    setRetrying(true);
    const ok = await props.onRetry();
    setRetrying(false);
    if (!ok) {
      toastManager.add({
        type: "error",
        title: "Could not retry voice transcription",
        description: "Try again in a moment.",
      });
    }
  };

  return (
    <div
      className="flex min-w-0 max-w-full flex-col gap-1.5"
      data-voice-transcript-slot={props.attachmentId}
      data-voice-transcript-status={props.entry.status}
    >
      {isCompleted ? (
        <div className="flex min-w-0 items-start gap-1.5">
          <div className="min-w-0 flex-1">{props.renderText(props.entry.transcript ?? "")}</div>
          {hasPlayableAudio ? (
            <SharedTooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={showAudio ? "Hide original voice audio" : "Play original voice audio"}
                  aria-pressed={showAudio}
                  onClick={() => setShowAudio((open) => !open)}
                />
              }
              label={showAudio ? "Hide original audio" : "Voice message · play original audio"}
            >
              <AudioLinesIcon className="size-3.5" aria-hidden="true" />
            </SharedTooltipTrigger>
          ) : (
            <span
              className="mt-0.5 inline-flex shrink-0 items-center text-muted-foreground"
              aria-label="Voice message"
            >
              <AudioLinesIcon className="size-3.5" aria-hidden="true" />
            </span>
          )}
        </div>
      ) : null}
      {playerOpen && file ? (
        <div
          className="max-w-full"
          data-voice-transcript-player={props.attachmentId}
          onPlayCapture={() => setShowAudio(true)}
        >
          <InlineAudioPreview
            name={file.name}
            sizeBytes={file.sizeBytes}
            voiceDuration={voiceMessageDuration(file)}
            variant={!isCompleted && props.bubbleVariant ? "bubble" : "chip"}
            environmentId={props.environmentId}
            resource={resource}
            {...(file.previewUrl !== undefined ? { src: file.previewUrl } : {})}
            onOpen={
              file.downloadable === false || !props.onFileOpen
                ? undefined
                : () => props.onFileOpen!(file)
            }
          />
        </div>
      ) : null}
      {!isCompleted ? (
        <VoiceTranscriptStatusLine
          status={isFailed ? "failed" : "pending"}
          action={
            isFailed && props.onRetry ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={retrying}
                onClick={() => void handleRetry()}
              >
                {retrying ? (
                  <Spinner className="size-3" />
                ) : (
                  <RotateCwIcon className="size-3" aria-hidden="true" />
                )}
                {retrying ? "Retrying…" : "Retry"}
              </Button>
            ) : null
          }
        />
      ) : null}
    </div>
  );
}

export function ChatVoiceMessageBody(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly messageId: MessageId;
  readonly text: string;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly voiceTranscripts: VoiceMessageTranscripts;
  readonly attachments: ReadonlyArray<ChatFileAttachment>;
  readonly canRetry: boolean;
  readonly bubbleVariant: boolean;
  readonly onFileOpen?: ((file: ChatFileAttachment) => void) | undefined;
  readonly renderText: (text: string) => ReactNode;
}) {
  const segments = splitVoiceMessageSegments({
    text: props.text,
    attachments: props.attachments,
    context: props.context,
    voiceTranscripts: props.voiceTranscripts,
  });
  const filesById = new Map(props.attachments.map((file) => [file.id, file]));

  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-voice-message-body="">
      {segments.map((segment) => {
        if (segment.type === "text") {
          const trimmedText = trimVoiceTextSegment(segment);
          if (trimmedText.length === 0) return null;
          return <div key={`text-${segment.start}`}>{props.renderText(trimmedText)}</div>;
        }
        return (
          <VoiceTranscriptSegment
            key={segment.attachmentId}
            attachmentId={segment.attachmentId}
            entry={segment.entry}
            file={filesById.get(segment.attachmentId)}
            environmentId={props.environmentId}
            bubbleVariant={props.bubbleVariant}
            onRetry={
              props.canRetry && props.threadId
                ? async () => {
                    const result = await retryChatVoiceTranscription(props.environmentId, {
                      threadId: props.threadId!,
                      messageId: props.messageId,
                      attachmentId: segment.attachmentId,
                    });
                    return result._tag === "Success";
                  }
                : undefined
            }
            onFileOpen={props.onFileOpen}
            renderText={props.renderText}
          />
        );
      })}
    </div>
  );
}
