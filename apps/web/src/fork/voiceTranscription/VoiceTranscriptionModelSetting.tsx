import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  defaultVoiceTranscriptionModelOptions,
  isProviderEnabledForVoiceTranscription,
  resolveVoiceTranscriptionPickerState,
} from "@t3tools/shared/fork/voiceTranscription";
import { createModelSelection } from "@t3tools/shared/model";

import { ProviderModelPicker } from "~/components/chat/ProviderModelPicker";
import { TraitsPicker } from "~/components/chat/TraitsPicker";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
} from "~/components/settings/settingsLayout";
import { useSearchableSetting } from "~/components/settings/settingsSearch";
import { useSettingsScope } from "~/components/settings/SettingsScopeContext";
import { useScopedModelDisabledReason } from "~/components/settings/useScopedModelAvailability";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "~/components/settings/useScopedSettings";
import { toastManager } from "~/components/ui/toast";
import { getAppModelOptionsForInstance } from "~/modelSelection";
import { deriveProviderInstanceEntries } from "~/providerInstances";
import { useEnvironmentProvidersIgnoringCheckedAt } from "~/state/environments";
import { EMPTY_SERVER_PROVIDERS } from "~/state/server";

interface AudioModelSettingProps {
  readonly id: "voice-transcription-model" | "voice-duplex-fast-model";
  readonly settingKey: "voiceTranscriptionModelSelection" | "voiceDuplexFastModelSelection";
  readonly name: string;
  readonly description: string;
}

export function VoiceTranscriptionModelSetting() {
  return (
    <AudioModelSetting
      id="voice-transcription-model"
      settingKey="voiceTranscriptionModelSelection"
      name="voice transcription model"
      description="Sends recordings (and recent conversation context when available) here for voice messages, non-audio fallback, and server dictation. Default uses an available audio-capable Antigravity account."
    />
  );
}

/** Chooses a model that can hear a recording, for transcription or for the fast voice agent. */
export function AudioModelSetting({ id, settingKey, name, description }: AudioModelSettingProps) {
  const setting = useSearchableSetting();
  const { environment, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed([settingKey]);
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const activeEnvironment = environment ?? connectedEnvironments[0];
  const providers =
    (activeEnvironment?.serverConfig
      ? providersByEnvironment.get(activeEnvironment.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;

  const { voiceProviders, selection, savedAvailable, defaultOptions } =
    resolveVoiceTranscriptionPickerState(
      { ...settings, voiceTranscriptionModelSelection: settings[settingKey] },
      providers,
    );
  const instanceEntries = deriveProviderInstanceEntries(voiceProviders);
  const hasProvider = voiceProviders.some((provider) =>
    isProviderEnabledForVoiceTranscription(provider),
  );
  const saved = settings[settingKey];
  const instanceEntry = selection
    ? instanceEntries.find((entry) => entry.instanceId === selection.instanceId)
    : undefined;
  const modelOptionsByInstance = new Map(
    instanceEntries.map((entry) => [
      entry.instanceId,
      getAppModelOptionsForInstance(
        settings,
        entry,
        entry.instanceId === selection?.instanceId ? selection.model : null,
      ),
    ]),
  );
  const modelDisabledReason = useScopedModelDisabledReason(settingKey, settings, instanceEntries);

  const saveSelection = (next: ModelSelection) => {
    const reason = modelDisabledReason(next.instanceId, next.model);
    if (reason) {
      toastManager.add({
        type: "error",
        title: `Could not save the ${name}`,
        description: reason,
      });
      return;
    }
    updateSettings({ [settingKey]: next });
  };

  return (
    <SettingsRow
      serverScoped
      settingKeys={[settingKey]}
      {...setting(id)}
      description={description}
      resetAction={
        connectedEnvironments.length > 0 && (saved !== null || mixed) ? (
          <SettingResetButton
            ariaLabel={`Reset ${name} to default`}
            onClick={() => updateSettings({ [settingKey]: null })}
          />
        ) : null
      }
      control={
        connectedEnvironments.length === 0 ? (
          <span className="text-sm text-muted-foreground">
            Connect an environment to choose its {name}.
          </span>
        ) : !hasProvider || selection === null ? (
          <span className="text-sm text-muted-foreground">
            {saved !== null
              ? `${saved.model} (unavailable)`
              : "No models that accept audio are available."}
          </span>
        ) : (
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <ProviderModelPicker
              environmentId={activeEnvironment?.environmentId ?? null}
              activeInstanceId={selection.instanceId}
              model={selection.model}
              lockedProvider={null}
              instanceEntries={instanceEntries}
              modelOptionsByInstance={modelOptionsByInstance}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              {...(mixed
                ? { triggerLabel: "Mixed" }
                : !savedAvailable
                  ? { triggerLabel: `${selection.model} (unavailable)` }
                  : {})}
              getModelDisabledReason={modelDisabledReason}
              onInstanceModelChange={(instanceId: ProviderInstanceId, model: string) => {
                if (!mixed && selection.instanceId === instanceId && selection.model === model) {
                  saveSelection(selection);
                  return;
                }
                const nextModel = voiceProviders
                  .find((provider) => provider.instanceId === instanceId)
                  ?.models.find((candidate) => candidate.slug === model);
                saveSelection(
                  createModelSelection(
                    instanceId,
                    model,
                    nextModel ? defaultVoiceTranscriptionModelOptions(nextModel) : undefined,
                  ),
                );
              }}
            />
            {instanceEntry && savedAvailable && !mixed ? (
              <TraitsPicker
                provider={instanceEntry.driverKind}
                models={instanceEntry.models}
                model={selection.model}
                modelOptions={selection.options ?? defaultOptions ?? []}
                allowPromptInjectedEffort={false}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                onModelOptionsChange={(nextOptions) =>
                  saveSelection(
                    createModelSelection(selection.instanceId, selection.model, nextOptions),
                  )
                }
              />
            ) : null}
          </div>
        )
      }
    />
  );
}
