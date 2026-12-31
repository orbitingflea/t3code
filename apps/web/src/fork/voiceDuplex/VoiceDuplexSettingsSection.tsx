import {
  VOICE_DUPLEX_DESCRIPTION,
  VOICE_DUPLEX_SWITCHES,
  VOICE_DUPLEX_TITLE,
} from "@t3tools/shared/fork/voiceDuplexSettings";
import { ScopedSwitch } from "~/components/settings/ScopedSwitch";
import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { useSearchableSetting } from "~/components/settings/settingsSearch";
import {
  useScopedSettings,
  useUpdateScopedSettings,
} from "~/components/settings/useScopedSettings";
import { AudioModelSetting } from "../voiceTranscription/VoiceTranscriptionModelSetting";

export function VoiceDuplexSettingsSection() {
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();

  return (
    <SettingsSection title={VOICE_DUPLEX_TITLE}>
      <AudioModelSetting
        id="voice-duplex-fast-model"
        settingKey="voiceDuplexFastModelSelection"
        name="fast agent model"
        description={VOICE_DUPLEX_DESCRIPTION}
      />
      {VOICE_DUPLEX_SWITCHES.map(({ key, id, title }) => (
        <SettingsRow
          key={key}
          serverScoped
          settingKeys={[key]}
          {...setting(id)}
          control={
            <ScopedSwitch
              aria-label={title}
              settingKeys={[key]}
              checked={settings[key]}
              onCheckedChange={(checked) => updateSettings({ [key]: Boolean(checked) })}
            />
          }
        />
      ))}
    </SettingsSection>
  );
}
