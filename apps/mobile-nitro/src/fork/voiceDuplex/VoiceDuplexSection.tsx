import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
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

import { ChoiceRow, ToggleRow } from "../../features/settings/controls.tsx";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";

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
  const rows = buildVoiceTranscriptionChoiceRows(
    providers,
    voiceDuplexFastModelPickerSettings(props.settings),
  );

  const locked = (key: string) => !canUpdate || isManagedSettingPath(props.policy, key);
  return (
    <GroupedSection title={props.title} footer={VOICE_DUPLEX_DESCRIPTION}>
      {VOICE_DUPLEX_SWITCHES.map(({ key, title }) => (
        <ToggleRow
          key={key}
          title={title}
          value={props.settings[key]}
          disabled={locked(key)}
          onChange={(value) =>
            void runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
              environmentId: props.environmentId,
              input: { patch: { [key]: value } },
            })
          }
        />
      ))}
      {rows.map((row) => (
        <ChoiceRow
          key={row.key}
          title={row.label}
          {...(row.description ? { description: row.description } : {})}
          selected={row.selected}
          disabled={locked("voiceDuplexFastModelSelection")}
          onPress={() =>
            void runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
              environmentId: props.environmentId,
              input: { patch: { voiceDuplexFastModelSelection: row.selection } },
            })
          }
        />
      ))}
    </GroupedSection>
  );
}

export function VoiceDuplexSection() {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const connected = [...presentations.entries()].filter(
    ([, item]) => item.connection.phase === "connected" && item.serverConfig !== null,
  );
  return connected.map(([environmentId, item]) => (
    <EnvironmentVoiceDuplexSection
      key={environmentId}
      environmentId={environmentId}
      title={
        connected.length > 1
          ? `${VOICE_DUPLEX_TITLE} · ${item.entry.target.label}`
          : VOICE_DUPLEX_TITLE
      }
      settings={item.serverConfig!.settings}
      policy={item.serverConfig!.managedPolicy}
    />
  ));
}
