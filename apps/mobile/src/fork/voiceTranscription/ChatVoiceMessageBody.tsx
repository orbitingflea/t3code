import {
  createChatVoiceTranscriptionRetry,
  trimVoiceTextSegment,
} from "@t3tools/client-runtime/fork/chat-voice-transcription";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type {
  VoiceMessageTranscriptEntry,
  VoiceMessageTranscripts,
} from "@t3tools/contracts/fork/voiceTranscription";
import { splitVoiceMessageSegments } from "@t3tools/shared/fork/voiceTranscription";
import { type ReactNode, useState } from "react";
import { Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { cn } from "../../lib/cn";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentScope } from "../../state/session";

const retryChatVoiceTranscription = createChatVoiceTranscriptionRetry(
  connectionAtomRuntime,
  appAtomRegistry,
);

type RenderPlayer = (attachment: ChatAttachment, onPlaybackStart: () => void) => ReactNode;

/** One recording, replaced in place by its transcript. The player stays mounted once started. */
function VoiceTranscriptSegment(props: {
  readonly entry: VoiceMessageTranscriptEntry;
  readonly attachment: ChatAttachment | undefined;
  readonly tone: "bubble" | "plain";
  readonly onRetry: (() => Promise<boolean>) | null;
  readonly renderPlayer: RenderPlayer;
  readonly children: ReactNode;
}) {
  const [showAudio, setShowAudio] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const { attachment, entry, onRetry } = props;
  const completed = entry.status === "completed";
  const failed = entry.status === "failed";
  const bubble = props.tone === "bubble";
  const mutedText = bubble ? "text-user-bubble-foreground-muted" : "text-foreground-muted";
  const mutedIcon = bubble ? "accent-user-bubble-foreground-muted" : "accent-foreground-muted";

  const retry = async () => {
    if (onRetry === null || retrying) return;
    setRetrying(true);
    const ok = await onRetry();
    setRetrying(false);
    if (!ok) Dialog.alert("Could not retry voice transcription", "Try again in a moment.");
  };

  return (
    <View className="gap-1.5">
      {completed ? (
        <View className="flex-row items-start gap-1.5">
          <View className="min-w-0 shrink">{props.children}</View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              attachment === undefined
                ? "Voice message"
                : showAudio
                  ? "Hide original voice audio"
                  : "Play original voice audio"
            }
            accessibilityState={{ expanded: showAudio }}
            disabled={attachment === undefined}
            hitSlop={10}
            onPress={() => setShowAudio((open) => !open)}
            className="shrink-0 pt-1 active:opacity-70"
          >
            <SymbolView name="waveform" size={16} tintColorClassName={mutedIcon} />
          </Pressable>
        </View>
      ) : null}
      {attachment !== undefined && (!completed || showAudio)
        ? props.renderPlayer(attachment, () => setShowAudio(true))
        : null}
      {completed ? null : (
        <View className="min-h-6 flex-row items-center gap-1.5">
          {failed ? (
            <SymbolView
              name="exclamationmark.triangle"
              size={13}
              tintColorClassName="accent-danger-foreground"
            />
          ) : (
            <AppActivityIndicator size="small" colorClassName={mutedIcon} />
          )}
          <Text className={cn("shrink text-xs", mutedText)}>
            {failed ? "Transcription failed" : "Transcribing…"}
          </Text>
          {failed && onRetry !== null ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ busy: retrying, disabled: retrying }}
              disabled={retrying}
              hitSlop={10}
              onPress={() => void retry()}
              className="flex-row items-center gap-1 pl-1 active:opacity-70"
            >
              <SymbolView
                name="arrow.clockwise"
                size={12}
                tintColorClassName={bubble ? "accent-user-bubble-foreground" : "accent-foreground"}
              />
              <Text
                className={cn(
                  "font-t3-medium text-xs",
                  bubble ? "text-user-bubble-foreground" : "text-foreground",
                )}
              >
                {retrying ? "Retrying…" : "Retry"}
              </Text>
            </Pressable>
          ) : null}
        </View>
      )}
    </View>
  );
}

/** Web's ChatVoiceMessageBody: a voice message's text and recordings in the order they were made. */
export function ChatVoiceMessageBody(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly text: string;
  readonly context: OrchestrationMessageContext | undefined;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly voiceTranscripts: VoiceMessageTranscripts;
  readonly tone: "bubble" | "plain";
  readonly renderPlayer: RenderPlayer;
  /** `key` names the segment within the message. */
  readonly renderText: (text: string, key: string) => ReactNode;
}) {
  const canRetry = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  return (
    <View className="gap-1.5">
      {splitVoiceMessageSegments(props).map((segment) => {
        if (segment.type === "text") {
          const text = trimVoiceTextSegment(segment);
          const key = `text-${segment.start}`;
          return text.length === 0 ? null : <View key={key}>{props.renderText(text, key)}</View>;
        }
        const { attachmentId, entry } = segment;
        return (
          <VoiceTranscriptSegment
            key={attachmentId}
            entry={entry}
            attachment={props.attachments.find(({ id }) => id === attachmentId)}
            tone={props.tone}
            onRetry={
              canRetry
                ? async () => {
                    const { threadId, messageId } = props;
                    const result = await retryChatVoiceTranscription(props.environmentId, {
                      threadId,
                      messageId,
                      attachmentId,
                    });
                    return result._tag === "Success";
                  }
                : null
            }
            renderPlayer={props.renderPlayer}
          >
            {props.renderText(entry.transcript ?? "", attachmentId)}
          </VoiceTranscriptSegment>
        );
      })}
    </View>
  );
}
