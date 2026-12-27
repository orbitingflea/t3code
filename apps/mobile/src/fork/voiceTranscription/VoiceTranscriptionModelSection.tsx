import { useAtomValue } from "@effect/atom-react";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { buildVoiceTranscriptionChoiceRows } from "@t3tools/shared/fork/voiceTranscription";

import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { SettingsSection } from "../../features/settings/components/SettingsSection";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

function EnvironmentVoiceTranscriptionModelSection(props: {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly settings: ServerSettings;
  readonly managed: boolean;
}) {
  const providers = useAtomValue(serverEnvironment.providersValueAtom(props.environmentId));
  const canUpdate = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(props.environmentId),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "voice transcription model update",
    reportFailure: true,
  });
  const rows = buildVoiceTranscriptionChoiceRows(providers, props.settings);
  if (rows.length === 0) return null;

  const disabled = props.managed || !canUpdate;
  return (
    <SettingsSection
      title={props.title}
      footer="Sends recordings and recent conversation context to the chosen model for voice messages (including non-audio fallback) and server dictation. Default uses the first available audio-capable Antigravity account for the project."
    >
      {rows.map((row, index) => (
        <ListChoiceRow
          key={row.key}
          label={row.label}
          {...(row.description ? { description: row.description } : {})}
          selected={row.selected}
          separated={index > 0}
          disabled={disabled}
          onPress={() =>
            void updateSettings({
              environmentId: props.environmentId,
              input: { patch: { voiceTranscriptionModelSelection: row.selection } },
            })
          }
        />
      ))}
    </SettingsSection>
  );
}

export function VoiceTranscriptionModelSection() {
  const { environments } = useEnvironments();
  const connected = environments.filter(
    (env) => env.connection.phase === "connected" && env.serverConfig != null,
  );
  return connected.map((env) => (
    <EnvironmentVoiceTranscriptionModelSection
      key={env.environmentId}
      environmentId={env.environmentId}
      title={
        connected.length > 1
          ? `Voice transcription model · ${env.label}`
          : "Voice transcription model"
      }
      settings={env.serverConfig!.settings}
      managed={isManagedSettingPath(
        env.serverConfig!.managedPolicy,
        "voiceTranscriptionModelSelection",
      )}
    />
  ));
}
