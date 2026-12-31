import type {
  LiveVoiceSessionSnapshot,
  LiveVoiceTarget,
} from "@t3tools/client-runtime/fork/live-voice-session";
import { msg } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";

export function liveVoiceStatusLabel(
  snapshot: LiveVoiceSessionSnapshot<LiveVoiceTarget>,
  m: MessageResolver,
): string {
  if (snapshot.error !== null) return snapshot.error;
  if (snapshot.assistantPlayback === "speaking") return m(msg("Assistant speaking"));
  if (snapshot.assistantPlayback === "synthesizing") return m(msg("Preparing reply…"));
  const spoken = snapshot.mode === "spoken";
  const fast = !spoken && snapshot.fastAgent;
  switch (snapshot.phase) {
    case "idle":
      return "";
    case "preparing":
      return spoken
        ? m(msg("Preparing voice call…"))
        : fast
          ? m(msg("Preparing live voice fast…"))
          : m(msg("Preparing live voice…"));
    case "listening":
      return m(msg({ context: "voice input status" })`Listening`);
    case "speaking":
      return m(msg({ context: "voice input status" })`Hearing you`);
    case "checking_pause":
      return m(msg("Checking pause…"));
    case "sending":
      return m(msg("Sending…"));
    case "muted":
      return m(msg({ context: "voice input status" })`Muted`);
    case "error":
      return spoken
        ? m(msg("Voice call error"))
        : fast
          ? m(msg("Live voice fast error"))
          : m(msg("Live voice error"));
  }
}
