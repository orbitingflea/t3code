import { useAtomValue } from "@effect/atom-react";
import { resolveServerModelDictationStatus } from "@t3tools/shared/fork/voiceTranscription";

import * as Dialog from "../../components/ui/Dialog";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { SettingsSection } from "../../features/settings/components/SettingsSection";
import type { EnvironmentPresentation } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { VoiceStatusRow } from "../../features/settings/VoiceModelSection";
import { serverModelVoiceConnectionAtom } from "../../features/voice-input/voiceDestination";

function useServerModelState(environment: EnvironmentPresentation) {
  const usable = useAtomValue(serverModelVoiceConnectionAtom(environment.environmentId)) !== null;
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environment.environmentId));
  const settings = environment.serverConfig?.settings;
  const status = settings ? resolveServerModelDictationStatus(settings, providers) : null;
  return { usable, status };
}

export function useServerModelEnvironmentReady(environment: EnvironmentPresentation): boolean {
  const { usable, status } = useServerModelState(environment);
  return usable && status?.available === true;
}

export function confirmServerModelEnvironment(
  environment: EnvironmentPresentation,
  onConfirm: () => void,
) {
  Dialog.confirm({
    title: `Send audio and context to ${environment.label}?`,
    message: `Finished recordings and recent conversation context will be sent to ${environment.displayUrl ?? environment.label} and forwarded to its Antigravity provider for transcription. You can switch back to This device at any time.`,
    confirmText: "Use server model",
    onConfirm,
  });
}

export function chooseServerModelOrCloud(
  environment: EnvironmentPresentation,
  onServerModel: () => void,
  onCloud: () => void,
) {
  void Dialog.choose(environment.label, [
    { text: "Server model (context-aware)", onPress: onServerModel },
    { text: "Cloud provider", onPress: onCloud },
  ]);
}

export function ServerModelDictationStatus(props: {
  readonly environment: EnvironmentPresentation;
}) {
  const { usable, status } = useServerModelState(props.environment);
  return (
    <VoiceStatusRow
      label={status?.available ? `Server model · ${status.modelLabel}` : "Server model"}
      description={
        !usable
          ? "Not connected"
          : status && !status.available
            ? status.reason
            : `Audio is sent to ${props.environment.label} with conversation context.`
      }
    />
  );
}

export function ServerModelDictationChoice(props: {
  readonly environment: EnvironmentPresentation;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const { usable, status } = useServerModelState(props.environment);
  const ready = usable && status?.available === true;
  return (
    <SettingsSection title="Server model">
      <ListChoiceRow
        label="Server model (context-aware)"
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
    </SettingsSection>
  );
}
