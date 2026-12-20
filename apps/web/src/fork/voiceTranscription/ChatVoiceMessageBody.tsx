import type {
  ChatAttachment,
  EnvironmentId,
  MessageId,
  OrchestrationMessageContext,
  ThreadId,
  VoiceMessageTranscriptEntry,
  VoiceMessageTranscripts,
} from "@t3tools/contracts";
import { splitVoiceMessageSegments } from "@t3tools/shared/fork/voiceTranscription";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { MicIcon, RotateCwIcon, TriangleAlertIcon } from "lucide-react";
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
  readonly failedLabel: string;
  readonly pendingLabel: string;
  readonly action?: ReactNode;
}) {
  if (props.status === "failed") {
    return (
      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        <TriangleAlertIcon className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
        <span>{props.failedLabel}</span>
        {props.action}
      </div>
    );
  }
  return (
    <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
      <Spinner className="size-3" />
      <span>{props.pendingLabel}</span>
    </div>
  );
}

function CompletedVoiceSegment(props: {
  readonly attachmentId: string;
  readonly text: string;
  readonly file: ChatFileAttachment | undefined;
  readonly environmentId: EnvironmentId;
  readonly onFileOpen: (file: ChatFileAttachment) => void;
  readonly renderText: (text: string) => ReactNode;
}) {
  const [showAudio, setShowAudio] = useState(false);
  const resource = voiceAttachmentResource(props.file);
  const hasPlayableAudio = props.file !== undefined && resource !== undefined;

  return (
    <div
      className="flex min-w-0 flex-col gap-1.5"
      data-voice-transcript-slot={props.attachmentId}
      data-voice-transcript-status="completed"
    >
      <div className="flex min-w-0 items-start gap-1.5">
        <div className="min-w-0 flex-1">{props.renderText(props.text)}</div>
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
            <MicIcon className="size-3.5" aria-hidden="true" />
          </SharedTooltipTrigger>
        ) : (
          <span
            className="mt-0.5 inline-flex shrink-0 items-center text-muted-foreground"
            aria-label="Voice message"
          >
            <MicIcon className="size-3.5" aria-hidden="true" />
          </span>
        )}
      </div>
      {showAudio && props.file ? (
        <div className="max-w-full" data-voice-transcript-player={props.attachmentId}>
          <InlineAudioPreview
            name={props.file.name}
            voiceDuration={voiceMessageDuration(props.file)}
            variant="chip"
            environmentId={props.environmentId}
            resource={resource}
            onOpen={() => props.onFileOpen(props.file!)}
          />
        </div>
      ) : null}
    </div>
  );
}

function PendingOrFailedVoiceSegment(props: {
  readonly attachmentId: string;
  readonly entry: VoiceMessageTranscriptEntry;
  readonly file: ChatFileAttachment | undefined;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly messageId: MessageId;
  readonly canRetry: boolean;
  readonly bubbleVariant: boolean;
  readonly onFileOpen: (file: ChatFileAttachment) => void;
}) {
  const [retrying, setRetrying] = useState(false);
  const resource = voiceAttachmentResource(props.file);
  const file = props.file;
  const isFailed = props.entry.status === "failed";

  const handleRetry = async () => {
    if (!props.threadId || retrying) return;
    setRetrying(true);
    const result = await retryChatVoiceTranscription(props.environmentId, {
      threadId: props.threadId,
      messageId: props.messageId,
      attachmentId: props.attachmentId,
    });
    setRetrying(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: "Could not retry voice transcription",
        description: "Try again in a moment.",
      });
    }
  };

  return (
    <div
      className="flex max-w-full flex-col gap-1"
      data-voice-transcript-slot={props.attachmentId}
      data-voice-transcript-status={props.entry.status}
    >
      {file ? (
        <InlineAudioPreview
          name={file.name}
          voiceDuration={voiceMessageDuration(file)}
          variant={props.bubbleVariant ? "bubble" : "chip"}
          environmentId={props.environmentId}
          resource={resource}
          onOpen={file.downloadable === false ? undefined : () => props.onFileOpen(file)}
        />
      ) : null}
      <VoiceTranscriptStatusLine
        status={isFailed ? "failed" : "pending"}
        failedLabel="Transcription failed"
        pendingLabel="Transcribing…"
        action={
          isFailed && props.canRetry && props.threadId ? (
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
    </div>
  );
}

export function ChatVoiceQueuedPreview(props: {
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly voiceTranscripts: VoiceMessageTranscripts;
}) {
  const segments = splitVoiceMessageSegments({
    text: props.text,
    attachments: props.attachments,
    context: props.context,
    voiceTranscripts: props.voiceTranscripts,
  });
  return (
    <div className="flex flex-col gap-1" data-queued-voice-preview="">
      {segments.map((segment) => {
        if (segment.type === "text") {
          const trimmed = segment.text.trim();
          if (trimmed.length === 0) return null;
          return (
            <p key={`text-${segment.start}`} className="whitespace-pre-wrap wrap-anywhere">
              {trimmed}
            </p>
          );
        }
        if (segment.entry.status === "completed") {
          return (
            <p
              key={segment.attachmentId}
              className="flex items-start gap-1.5 whitespace-pre-wrap wrap-anywhere"
            >
              <MicIcon
                className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
              <span>{segment.entry.transcript}</span>
            </p>
          );
        }
        return (
          <VoiceTranscriptStatusLine
            key={segment.attachmentId}
            status={segment.entry.status}
            failedLabel="Voice transcription failed"
            pendingLabel="Transcribing voice…"
          />
        );
      })}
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
  readonly onFileOpen: (file: ChatFileAttachment) => void;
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
          const trimmedText = segment.text.trim();
          if (trimmedText.length === 0) return null;
          return <div key={`text-${segment.start}`}>{props.renderText(trimmedText)}</div>;
        }
        const file = filesById.get(segment.attachmentId);
        if (segment.entry.status === "completed") {
          return (
            <CompletedVoiceSegment
              key={segment.attachmentId}
              attachmentId={segment.attachmentId}
              text={segment.entry.transcript ?? ""}
              file={file}
              environmentId={props.environmentId}
              onFileOpen={props.onFileOpen}
              renderText={props.renderText}
            />
          );
        }
        return (
          <PendingOrFailedVoiceSegment
            key={segment.attachmentId}
            attachmentId={segment.attachmentId}
            entry={segment.entry}
            file={file}
            environmentId={props.environmentId}
            threadId={props.threadId}
            messageId={props.messageId}
            canRetry={props.canRetry}
            bubbleVariant={props.bubbleVariant}
            onFileOpen={props.onFileOpen}
          />
        );
      })}
    </div>
  );
}
