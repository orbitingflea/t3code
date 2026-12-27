import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { buildVoiceTranscriptionChoiceRows } from "@t3tools/shared/fork/voiceTranscription";

import { ChoiceRow } from "../../features/settings/controls.tsx";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";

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
  const rows = buildVoiceTranscriptionChoiceRows(providers, props.settings);
  if (rows.length === 0) return null;

  const disabled = props.managed || !canUpdate;
  return (
    <GroupedSection
      title={props.title}
      footer="Sends recordings and recent conversation context to the chosen model for voice messages (including non-audio fallback) and server dictation. Default uses the first available audio-capable Antigravity account for the project."
    >
      {rows.map((row) => (
        <ChoiceRow
          key={row.key}
          title={row.label}
          {...(row.description ? { description: row.description } : {})}
          selected={row.selected}
          disabled={disabled}
          onPress={() =>
            void runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
              environmentId: props.environmentId,
              input: { patch: { voiceTranscriptionModelSelection: row.selection } },
            })
          }
        />
      ))}
    </GroupedSection>
  );
}

export function VoiceTranscriptionModelSection() {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const connected = [...presentations.entries()].filter(
    ([, item]) => item.connection.phase === "connected" && item.serverConfig !== null,
  );
  return connected.map(([environmentId, item]) => (
    <EnvironmentVoiceTranscriptionModelSection
      key={environmentId}
      environmentId={environmentId}
      title={
        connected.length > 1
          ? `Voice transcription model · ${item.entry.target.label}`
          : "Voice transcription model"
      }
      settings={item.serverConfig!.settings}
      managed={isManagedSettingPath(
        item.serverConfig!.managedPolicy,
        "voiceTranscriptionModelSelection",
      )}
    />
  ));
}
