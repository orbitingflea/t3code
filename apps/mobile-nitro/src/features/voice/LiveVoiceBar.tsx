import { matchesLiveVoiceTarget } from "@t3tools/client-runtime/fork/live-voice-session";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { GlassSurface } from "../../ui/GlassSurface.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { LiveVoiceFastIcon } from "./LiveVoiceFastIcon.tsx";
import { liveVoiceSession, useLiveVoiceSession } from "./liveVoiceSession.ts";
import { liveVoiceStatusLabel } from "./liveVoiceStatus.ts";
import { useReplySpeechOptions } from "./replySpeechOptions.ts";

const ACTION = 44;
const ICON = 16;
const TINT = 32;

function BarAction(props: {
  readonly icon: string;
  readonly title: string;
  readonly onPress: () => void;
  readonly tone?: "danger";
}) {
  const theme = useTheme();
  const danger = props.tone === "danger";
  return (
    <Pressable
      onPress={props.onPress}
      accessibilityTitle={props.title}
      layout={{ width: ACTION, height: ACTION, justifyContent: "center", alignItems: "center" }}
    >
      <View
        layout={{ width: TINT, height: TINT, justifyContent: "center", alignItems: "center" }}
        style={danger ? { background: theme.dangerBackground, cornerRadius: TINT / 2 } : undefined}
      >
        <Icon name={props.icon} size={ICON} color={danger ? theme.danger : theme.foreground} />
      </View>
    </Pressable>
  );
}

function ReplySpeechMenu(props: { readonly environmentId: EnvironmentId }) {
  const theme = useTheme();
  const m = useMessages();
  const options = useReplySpeechOptions(props.environmentId);
  return (
    <View
      layout={{ width: ACTION, height: ACTION, justifyContent: "center", alignItems: "center" }}
    >
      <Icon name="slider.horizontal.3" size={ICON} color={theme.foreground} />
      <MenuOverlay
        accessibilityTitle={m(msg("Reply voice"))}
        items={options.map((option) => ({
          id: option.id,
          title: option.title,
          subtitle: option.value,
          group: "",
          on: false,
          disabled: option.disabled,
        }))}
        onSelect={(id) => void options.find((option) => option.id === id)?.choose()}
      />
    </View>
  );
}

/** The live voice conversation running in this thread: what it is doing, mute and hang up. */
export function LiveVoiceBar(props: { readonly threadRef: ScopedThreadRef }) {
  const theme = useTheme();
  const m = useMessages();
  const snapshot = useLiveVoiceSession();
  const { phase, assistantPlayback } = snapshot;
  if (
    phase === "idle" ||
    snapshot.hangingUp ||
    !matchesLiveVoiceTarget(
      snapshot.target,
      props.threadRef.environmentId,
      props.threadRef.threadId,
    )
  ) {
    return null;
  }
  const failed = phase === "error";
  const hasError = failed || snapshot.error !== null;
  const muted = phase === "muted";
  const busy =
    phase === "preparing" ||
    phase === "checking_pause" ||
    phase === "sending" ||
    assistantPlayback === "synthesizing";
  return (
    <GlassSurface
      cornerRadius={ACTION / 2}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        minHeight: ACTION,
        paddingLeft: 16,
        paddingRight: 4,
      }}
    >
      <View layout={{ width: ICON, height: ICON, marginRight: 8 }}>
        {hasError ? (
          <Icon name="exclamationmark.circle" size={ICON} color={theme.danger} />
        ) : busy ? (
          <ActivityIndicator layout={{ width: ICON, height: ICON }} />
        ) : snapshot.mode === "spoken" ? (
          <Icon name="phone" size={ICON} color={muted ? theme.tertiary : theme.foreground} />
        ) : snapshot.fastAgent ? (
          <LiveVoiceFastIcon size={ICON} color={muted ? theme.tertiary : theme.foreground} />
        ) : (
          <Icon name="waveform" size={ICON} color={muted ? theme.tertiary : theme.foreground} />
        )}
      </View>
      <Text
        fontSize={14}
        color={hasError ? theme.danger : theme.foreground}
        numberOfLines={hasError ? 3 : 1}
        layout={{ flex: 1, paddingTop: 8, paddingBottom: 8 }}
      >
        {liveVoiceStatusLabel(snapshot, m)}
      </Text>
      {hasError ? (
        <BarAction
          icon="xmark"
          title={m(msg("Dismiss message"))}
          onPress={liveVoiceSession.dismissError}
        />
      ) : null}
      {assistantPlayback === "idle" ? null : (
        <BarAction
          icon="stop.fill"
          title={m(msg("Stop speaking"))}
          onPress={liveVoiceSession.stopReply}
        />
      )}
      {failed || snapshot.mode !== "spoken" ? null : (
        <ReplySpeechMenu environmentId={props.threadRef.environmentId} />
      )}
      {failed || phase === "preparing" ? null : (
        <BarAction
          icon={muted ? "mic.slash" : "mic"}
          title={
            muted
              ? m(msg({ context: "microphone" })`Unmute`)
              : m(msg({ context: "microphone" })`Mute`)
          }
          onPress={liveVoiceSession.toggleMute}
        />
      )}
      {failed ? null : (
        <BarAction
          icon="phone.down.fill"
          title={m(msg("Hang up"))}
          onPress={liveVoiceSession.hangUp}
          tone="danger"
        />
      )}
    </GlassSurface>
  );
}
