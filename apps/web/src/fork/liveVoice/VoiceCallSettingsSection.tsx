import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { useSearchableSetting } from "~/components/settings/settingsSearch";
import { Switch } from "~/components/ui/switch";
import { updateClientSettings, useClientSettings } from "~/hooks/useSettings";
import { FORK_SETTING_TITLES } from "../forkCopy";
import { liveVoiceSession } from "./liveVoiceSession";

export function VoiceCallSettingsSection() {
  const setting = useSearchableSetting();
  const pauseMic = useClientSettings((settings) => settings.voiceCallPauseMicWhileSpeaking);
  // A call with read aloud off speaks with the system voice.
  const systemVoice = useClientSettings(
    ({ readAloud }) => readAloud.provider === "off" || readAloud.provider === "system",
  );

  return (
    <SettingsSection title="Voice call">
      <SettingsRow
        {...setting("voice-call-pause-microphone")}
        devicePreference
        description="Keeps a call from hearing its own replies, but you cannot interrupt them by talking. Always on with System voices."
        control={
          <Switch
            aria-label={FORK_SETTING_TITLES.voiceCallPauseMicrophone}
            checked={systemVoice || pauseMic}
            disabled={systemVoice}
            onCheckedChange={(checked) => {
              void updateClientSettings({ voiceCallPauseMicWhileSpeaking: checked }).finally(() =>
                liveVoiceSession.notifySpeechSettingsChanged(),
              );
            }}
          />
        }
      />
    </SettingsSection>
  );
}
