import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { buildVoiceTranscriptionChoiceRows } from "@t3tools/shared/fork/voiceTranscription";

import { ChoiceRow } from "../../features/settings/controls.tsx";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";

function EnvironmentVoiceTranscriptionModelSection(props: {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly saved: ModelSelection | null;
  readonly managed: boolean;
}) {
  const providers = useAtomValue(serverEnvironment.providersValueAtom(props.environmentId));
  const canUpdate = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(props.environmentId),
  );
  const rows = buildVoiceTranscriptionChoiceRows(providers, props.saved);
  if (rows.length === 0) return null;

  const disabled = props.managed || !canUpdate;
  return (
    <GroupedSection
      title={props.title}
      footer="Server model used to transcribe voice messages, including automatic fallback for non-audio models."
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
      saved={item.serverConfig!.settings.voiceTranscriptionModelSelection}
      managed={isManagedSettingPath(
        item.serverConfig!.managedPolicy,
        "voiceTranscriptionModelSelection",
      )}
    />
  ));
}
