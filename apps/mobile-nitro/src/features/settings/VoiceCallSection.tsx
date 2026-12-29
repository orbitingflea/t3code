import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { preferencesAtom, preferencesLoadedAtom } from "../../state/preferences.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useLiveVoiceSession } from "../voice/liveVoiceSession.ts";
import { saveVoiceCallPreferences, useReplySpeechOptions } from "../voice/replySpeechOptions.ts";
import { ToggleRow } from "./controls.tsx";

/** How a voice call reads the agent's replies aloud. */
export function VoiceCallSection() {
  const m = useMessages();
  const { voiceCallPauseMicWhileSpeaking } = useAtomValue(preferencesAtom);
  const loaded = useAtomValue(preferencesLoadedAtom);
  const liveVoice = useLiveVoiceSession();
  const callEnvironmentId =
    liveVoice.mode === "spoken" &&
    liveVoice.phase !== "idle" &&
    liveVoice.phase !== "error" &&
    !liveVoice.hangingUp
      ? liveVoice.target?.environmentId
      : undefined;
  const options = useReplySpeechOptions(callEnvironmentId);

  return (
    <GroupedSection title={m(msg("Voice call"))}>
      {options.map((option) => (
        <GroupedRow
          key={option.id}
          title={option.title}
          detail={option.value}
          chevron
          disabled={option.disabled}
          onPress={() => void option.choose()}
        />
      ))}
      <ToggleRow
        title={m(msg("Pause microphone during replies"))}
        description={m(msg("Turn this on if the agent hears its own voice."))}
        value={voiceCallPauseMicWhileSpeaking}
        disabled={!loaded}
        onChange={(value) =>
          void saveVoiceCallPreferences({ voiceCallPauseMicWhileSpeaking: value })
        }
      />
    </GroupedSection>
  );
}
