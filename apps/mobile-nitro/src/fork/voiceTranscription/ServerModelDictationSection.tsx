import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveServerModelDictationStatus } from "@t3tools/shared/fork/voiceTranscription";

import { ChoiceRow } from "../../features/settings/controls.tsx";
import { environmentPresentations } from "../../state/environments.ts";
import { serverEnvironment } from "../../state/server.ts";
import { serverModelVoiceConnectionAtom } from "../../state/voice.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { chooseOption, confirmAlert } from "../../ui/uikit.ts";

function useServerModelState(environmentId: EnvironmentId) {
  const usable = useAtomValue(serverModelVoiceConnectionAtom(environmentId)) !== null;
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const settings = useAtomValue(
    environmentPresentations.presentationAtom(environmentId),
    (entry) => entry?.serverConfig?.settings ?? null,
  );
  const status = settings ? resolveServerModelDictationStatus(settings, providers) : null;
  return { usable, status };
}

export function useServerModelEnvironmentReady(environmentId: EnvironmentId): boolean {
  const { usable, status } = useServerModelState(environmentId);
  return usable && status?.available === true;
}

export function confirmServerModelEnvironment(
  label: string,
  displayUrl: string | null,
): Promise<boolean> {
  return confirmAlert({
    title: `Send audio and context to ${label}?`,
    message: `Finished recordings and recent conversation context will be sent to ${displayUrl ?? label} and forwarded to its Antigravity provider for transcription. You can switch back to This device at any time.`,
    confirmTitle: "Use server model",
  });
}

export async function chooseServerModelOrCloud(
  label: string,
): Promise<"server-model" | "cloud" | null> {
  const index = await chooseOption(label, [
    { title: "Server model (context-aware)", selected: false },
    { title: "Cloud provider", selected: false },
  ]);
  return index === 0 ? "server-model" : index === 1 ? "cloud" : null;
}

export function ServerModelDictationStatus(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const { usable, status } = useServerModelState(props.environmentId);
  return (
    <GroupedRow
      icon="waveform"
      title={status?.available ? `Server model · ${status.modelLabel}` : "Server model"}
      subtitle={
        !usable
          ? "Not connected"
          : status && !status.available
            ? status.reason
            : `Audio is sent to ${props.label} with conversation context.`
      }
    />
  );
}

export function ServerModelDictationChoice(props: {
  readonly environmentId: EnvironmentId;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const { usable, status } = useServerModelState(props.environmentId);
  const ready = usable && status?.available === true;
  return (
    <GroupedSection title="Server model">
      <ChoiceRow
        title="Server model (context-aware)"
        description={
          !usable
            ? "Not available on this environment"
            : status?.available
              ? `${status.modelLabel} · uses recent conversation context.`
              : (status?.reason ?? "Uses the server's Voice transcription model.")
        }
        selected={props.selected}
        disabled={!ready}
        onPress={props.onSelect}
      />
    </GroupedSection>
  );
}
