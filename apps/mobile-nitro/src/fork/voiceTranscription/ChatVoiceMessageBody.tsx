import { createChatVoiceTranscriptionRetry } from "@t3tools/client-runtime/fork/chat-voice-transcription";
import { splitUserMessageFileQuotes } from "@t3tools/client-runtime/user-message";
import {
  AuthOrchestrationOperateScope,
  type ChatAttachment,
  type ComposerContextRecord,
  type MessageId,
  type OrchestrationMessageContext,
  type ScopedThreadRef,
  type VoiceMessageTranscriptEntry,
  type VoiceMessageTranscripts,
} from "@t3tools/contracts";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { splitVoiceMessageSegments } from "@t3tools/shared/fork/voiceTranscription";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { type ReactNode, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { VoiceMessage } from "../../features/thread/AttachmentStrip.tsx";
import {
  userMessageMarkdown,
  withoutAssistantCitations,
  withSecretNames,
} from "../../features/thread/userMessageText.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";

const retryChatVoiceTranscription = createChatVoiceTranscriptionRetry(
  connectionAtomRuntime,
  appAtomRegistry,
);

/** What the timeline's bubble draws for one piece of a voice message's text. */
export function voiceTextContent(
  source: string,
  records: readonly ComposerContextRecord[] | undefined,
) {
  const body = splitUserMessageFileQuotes(withSecretNames(source), records);
  const shown = withoutAssistantCitations(
    replaceComposerContextReferences(body.text, (reference) => reference.label || reference.kind),
  );
  const text = shown.trim();
  return {
    citations: collectAssistantCitations(body.text),
    quotes: body.quotes,
    shown,
    text,
    markdown: text.length > 0 ? userMessageMarkdown(body.text, shown) : null,
  };
}

function VoiceTranscriptSegment(props: {
  readonly entry: VoiceMessageTranscriptEntry;
  readonly attachment: ChatAttachment | undefined;
  readonly tone: "bubble" | "plain";
  readonly onRetry: (() => Promise<boolean>) | null;
  readonly onOpen: (attachment: ChatAttachment) => void;
  readonly children: ReactNode;
}) {
  const theme = useTheme();
  const [retrying, setRetrying] = useState(false);
  const { attachment, entry, onRetry } = props;
  const failed = entry.status === "failed";
  const foreground = props.tone === "bubble" ? theme.userBubbleForeground : theme.foreground;
  const muted = props.tone === "bubble" ? theme.userBubbleForegroundMuted : theme.muted;

  const retry = async () => {
    if (onRetry === null || retrying) return;
    setRetrying(true);
    const ok = await onRetry();
    setRetrying(false);
    if (!ok) alert("Could not retry voice transcription", "Try again in a moment.");
  };

  if (entry.status === "completed") {
    return (
      <View layout={{ flexDirection: "row", alignItems: "flex-start" }}>
        <View layout={{ flexShrink: 1, minWidth: 0 }}>{props.children}</View>
        <Pressable
          disabled={attachment === undefined}
          onPress={() => attachment && props.onOpen(attachment)}
          layout={{ flexShrink: 0, paddingLeft: 8, paddingTop: 3, paddingBottom: 3 }}
        >
          <Icon name="waveform" size={16} color={muted} />
        </Pressable>
      </View>
    );
  }
  const duration = attachment === undefined ? null : voiceMessageDuration(attachment);
  return (
    <View layout={{ gap: 6 }}>
      {attachment === undefined || duration === null ? null : (
        <Pressable onPress={() => props.onOpen(attachment)} layout={{ alignSelf: "flex-start" }}>
          <VoiceMessage duration={duration} />
        </Pressable>
      )}
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 28 }}>
        {failed ? (
          <Icon name="exclamationmark.triangle" size={13} color={theme.danger} />
        ) : (
          <ActivityIndicator layout={{ width: 16, height: 16 }} />
        )}
        <Text fontSize={12} color={muted} layout={{ flexShrink: 1 }}>
          {failed ? "Transcription failed" : "Transcribing…"}
        </Text>
        {failed && onRetry !== null ? (
          <Pressable
            disabled={retrying}
            onPress={() => void retry()}
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              minHeight: 28,
              paddingLeft: 6,
              paddingRight: 6,
            }}
          >
            <Icon name="arrow.clockwise" size={12} color={foreground} />
            <Text fontSize={12} fontWeight="medium" color={foreground}>
              {retrying ? "Retrying…" : "Retry"}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

/**
 * Web's ChatVoiceMessageBody: a voice message's text and recordings in the order they were made,
 * each recording replaced in place by its transcript. Recordings play in the attachment viewer.
 */
export function ChatVoiceMessageBody(props: {
  /** The thread that holds the message, which inherited history keeps as its source. */
  readonly threadRef: ScopedThreadRef;
  readonly messageId: MessageId;
  readonly text: string;
  readonly context: OrchestrationMessageContext | undefined;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly voiceTranscripts: VoiceMessageTranscripts;
  readonly tone: "bubble" | "plain";
  readonly onOpen: (attachment: ChatAttachment) => void;
  readonly renderText: (text: string) => ReactNode;
}) {
  const { environmentId, threadId } = props.threadRef;
  const canRetry = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  return (
    <View layout={{ gap: 6 }}>
      {splitVoiceMessageSegments(props).map((segment) => {
        if (segment.type === "text") {
          const text = segment.text.trim();
          return text.length === 0 ? null : (
            <View key={`text-${segment.start}`} layout={{ gap: 8 }}>
              {props.renderText(text)}
            </View>
          );
        }
        const { attachmentId, entry } = segment;
        return (
          <VoiceTranscriptSegment
            key={attachmentId}
            entry={entry}
            attachment={props.attachments.find(({ id }) => id === attachmentId)}
            tone={props.tone}
            onOpen={props.onOpen}
            onRetry={
              canRetry
                ? async () => {
                    const { messageId } = props;
                    const result = await retryChatVoiceTranscription(environmentId, {
                      threadId,
                      messageId,
                      attachmentId,
                    });
                    return result._tag === "Success";
                  }
                : null
            }
          >
            {props.renderText(entry.transcript ?? "")}
          </VoiceTranscriptSegment>
        );
      })}
    </View>
  );
}

/**
 * A queued message's recordings without its words, which the queue row already shows. They sit
 * outside the row's edit area, whose menu overlay would take their taps.
 */
export function QueuedVoiceRecordings(props: {
  readonly threadRef: ScopedThreadRef;
  readonly messageId: MessageId;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly voiceTranscripts: VoiceMessageTranscripts;
  readonly show: "completed" | "unfinished";
  readonly onOpen: (attachment: ChatAttachment) => void;
}) {
  const shown = Object.entries(props.voiceTranscripts).filter(
    ([, { status }]) => (status === "completed") === (props.show === "completed"),
  );
  if (shown.length === 0) return null;
  return (
    <View layout={{ paddingBottom: props.show === "unfinished" ? 8 : 0 }}>
      <ChatVoiceMessageBody
        threadRef={props.threadRef}
        messageId={props.messageId}
        text=""
        context={undefined}
        attachments={props.attachments}
        voiceTranscripts={Object.fromEntries(shown)}
        tone="plain"
        onOpen={props.onOpen}
        renderText={() => null}
      />
    </View>
  );
}
