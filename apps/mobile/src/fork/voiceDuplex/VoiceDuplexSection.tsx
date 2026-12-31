import { useAtomValue } from "@effect/atom-react";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  VOICE_DUPLEX_DESCRIPTION,
  VOICE_DUPLEX_SWITCHES,
  VOICE_DUPLEX_TITLE,
  voiceDuplexFastModelPickerSettings,
} from "@t3tools/shared/fork/voiceDuplexSettings";
import { buildVoiceTranscriptionChoiceRows } from "@t3tools/shared/fork/voiceTranscription";

import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { SettingsSwitchRow } from "../../features/settings/components/SettingsSwitchRow";
import { SettingsSection } from "../../features/settings/components/SettingsSection";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

function EnvironmentVoiceDuplexSection(props: {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly settings: ServerSettings;
  readonly policy: ServerConfig["managedPolicy"];
}) {
  const providers = useAtomValue(serverEnvironment.providersValueAtom(props.environmentId));
  const canUpdate = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(props.environmentId),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "fast voice agent update",
    reportFailure: true,
  });
  const rows = buildVoiceTranscriptionChoiceRows(
    providers,
    voiceDuplexFastModelPickerSettings(props.settings),
  );

  const locked = (key: string) => !canUpdate || isManagedSettingPath(props.policy, key);
  return (
    <SettingsSection title={props.title} footer={VOICE_DUPLEX_DESCRIPTION}>
      {VOICE_DUPLEX_SWITCHES.map(({ key, title }) => (
        <SettingsSwitchRow
          key={key}
          label={title}
          value={props.settings[key]}
          disabled={locked(key)}
          onValueChange={(value) =>
            void updateSettings({
              environmentId: props.environmentId,
              input: { patch: { [key]: value } },
            })
          }
        />
      ))}
      {rows.map((row) => (
        <ListChoiceRow
          key={row.key}
          label={row.label}
          {...(row.description ? { description: row.description } : {})}
          selected={row.selected}
          separated
          disabled={locked("voiceDuplexFastModelSelection")}
          onPress={() =>
            void updateSettings({
              environmentId: props.environmentId,
              input: { patch: { voiceDuplexFastModelSelection: row.selection } },
            })
          }
        />
      ))}
    </SettingsSection>
  );
}

export function VoiceDuplexSection() {
  const { environments } = useEnvironments();
  const connected = environments.filter(
    (env) => env.connection.phase === "connected" && env.serverConfig != null,
  );
  return connected.map((env) => (
    <EnvironmentVoiceDuplexSection
      key={env.environmentId}
      environmentId={env.environmentId}
      title={connected.length > 1 ? `${VOICE_DUPLEX_TITLE} · ${env.label}` : VOICE_DUPLEX_TITLE}
      settings={env.serverConfig!.settings}
      policy={env.serverConfig!.managedPolicy}
    />
  ));
}
