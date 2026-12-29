import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import * as Option from "effect/Option";
import * as Speech from "expo-speech";
import { plural, part, T, useGT } from "gt-react-native";
import { ScrollView, TextInput, View } from "react-native";
import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  canConfigureSpeechProvider,
  checkSpeechProviderReadiness,
  speechProviderApiKey,
} from "@t3tools/client-runtime/fork/speech-provider-readiness";
import { mergeReadAloudSettingsUpdate } from "@t3tools/client-runtime/fork/spoken-call-speech";
import {
  cloudSpeechSynthesisApiKeyProvider,
  cloudSpeechSynthesisCompanyName,
  cloudSpeechSynthesisHostAuthSummary,
  cloudSpeechSynthesisRemoveKeyHostAuthDescription,
  cloudSpeechSynthesisSupportsHostAuth,
} from "@t3tools/contracts/fork/cloudSpeechSynthesis";
import {
  CloudSpeechSynthesisProvider,
  DEFAULT_READ_ALOUD_SETTINGS,
  READ_ALOUD_LABELS,
  READ_ALOUD_SPEEDS,
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
  WORD_TIMING_MODEL_ID,
  type ReadAloudSettings,
  type SpeechSynthesisCatalog,
  type SpeechSynthesisProvider,
} from "@t3tools/contracts/readAloud";
import { CLOUD_SPEECH_PROVIDER_NAMES, type CloudSpeechKeys } from "@t3tools/contracts/speech";
import {
  cancelSpeechSynthesisModelDownload,
  downloadSpeechSynthesisModel,
  getCloudSpeechKeys,
  getSpeechSynthesisModels,
  isSpeechModelBusyError,
  removeSpeechSynthesisModel,
  setCloudSpeechKey,
  speechModelDownloadErrorDetail,
} from "@t3tools/client-runtime/voice-input";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironments } from "../../state/environments";
import {
  environmentSession,
  readEnvironmentScope,
  useEnvironmentScope,
  usePreparedConnection,
} from "../../state/session";
import { AppText as Text } from "../../components/ui/AppText";
import { ListSection } from "../../components/ui/ListSection";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Sheet } from "../../components/ui/Sheet";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { OpenRouterSignIn } from "./OpenRouterSignIn";
import { CatalogPicker } from "./CatalogPicker";
import { runSpeech } from "../voice-input/voiceDestination";
import { readAloudController } from "../read-aloud/playback";
import { useReadAloudSettings } from "../read-aloud/useReadAloudSettings";

export function ReadAloudSection() {
  const gt = useGT();
  const speedFormat = new Intl.NumberFormat(useFormattingLocale());
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const settings = useReadAloudSettings();
  const [setupTarget, setSetupTarget] = useState<{
    readonly provider: SpeechSynthesisProvider;
    readonly environmentId: EnvironmentId;
    readonly version: number;
  } | null>(null);
  const inspectedProvider = setupTarget?.provider ?? settings.provider;
  const inspectedEnvironmentId = setupTarget?.environmentId ?? settings.environmentId;
  const prepared = Option.getOrNull(usePreparedConnection(inspectedEnvironmentId));
  const canManage = useEnvironmentScope(inspectedEnvironmentId, AuthSettingsWriteScope);
  const { environments } = useEnvironments();

  const [sheet, setSheet] = useState<"source" | "model" | "voice" | "speed" | null>(null);
  const switchAbort = useRef<AbortController | null>(null);
  const installSourceVersion = useRef(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The preview belongs to this screen, so leaving it stops the sample.
  useEffect(
    () => () => {
      switchAbort.current?.abort();
      installSourceVersion.current++;
      if (readAloudController.getSnapshot().id === "preview") readAloudController.stop();
    },
    [],
  );
  const [catalogVersion, setCatalogVersion] = useState(0);
  const catalogKey = JSON.stringify([inspectedEnvironmentId, inspectedProvider]);
  const [catalogState, setCatalogState] = useState<{
    key: string;
    version: number;
    catalog: SpeechSynthesisCatalog;
    failed: boolean;
    /** Which hosted providers have a key on the environment, for a hosted provider. */
    keys: CloudSpeechKeys | null;
  }>({
    key: "",
    version: -1,
    catalog: EMPTY_SPEECH_SYNTHESIS_CATALOG,
    failed: false,
    keys: null,
  });
  const catalog =
    catalogState.key === catalogKey ? catalogState.catalog : EMPTY_SPEECH_SYNTHESIS_CATALOG;
  const catalogError =
    catalogState.key === catalogKey
      ? catalogState.failed
        ? gt`Could not load speech models. Check the environment connection and speech server setup.`
        : catalog.error || ""
      : "";
  const model = setupTarget ? catalog.defaultModel : settings.model || catalog.defaultModel;
  const [voices, setVoices] = useState<Speech.Voice[]>([]);
  const [error, setError] = useState("");
  const [keyDraft, setKeyDraft] = useState({ key: "", value: "" });
  const key = keyDraft.key === catalogKey ? keyDraft.value : "";
  const setKey = (value: string) => setKeyDraft({ key: catalogKey, value });
  const keyRequestVersion = useRef(0);
  const state = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  const change = (patch: Partial<ReadAloudSettings>) => {
    readAloudController.stop();
    const providerChanged = patch.provider !== undefined && patch.provider !== settings.provider;
    const envChanged =
      patch.environmentId !== undefined && patch.environmentId !== settings.environmentId;
    if (providerChanged || envChanged) {
      switchAbort.current?.abort();
      switchAbort.current = null;
      setSetupTarget(null);
      keyRequestVersion.current++;
      installSourceVersion.current++;
      setKey("");
      setError("");
    }
    void savePreferences({
      transform: (current) => ({
        readAloud: mergeReadAloudSettingsUpdate(
          current.readAloud ?? DEFAULT_READ_ALOUD_SETTINGS,
          settings,
          patch,
        ),
      }),
    });
  };
  const apiKeyProvider = speechProviderApiKey(inspectedProvider) ?? catalog.apiKeyProvider;
  const cloud = apiKeyProvider !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read installed system voices from the native speech engine.
  useEffect(() => {
    let mounted = true;
    void Speech.getAvailableVoicesAsync().then(
      (value) => {
        if (mounted) setVoices(value);
      },
      () => {},
    );
    return () => {
      mounted = false;
    };
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load models and invalidate speech requests when their environment or provider changes.
  useEffect(() => {
    if (!prepared || inspectedProvider === "system" || inspectedProvider === "off") return;
    const abort = new AbortController();
    const keys =
      inspectedProvider === "local"
        ? null
        : runSpeech(getCloudSpeechKeys(prepared), abort.signal).catch(() => null);
    void Promise.all([
      runSpeech(getSpeechSynthesisModels(prepared, inspectedProvider), abort.signal),
      keys,
    ]).then(
      ([value, keys]) => {
        if (!abort.signal.aborted)
          setCatalogState({
            key: catalogKey,
            version: catalogVersion,
            catalog: value,
            failed: false,
            keys,
          });
      },
      () => {
        if (!abort.signal.aborted)
          setCatalogState((previous) => ({
            key: catalogKey,
            version: catalogVersion,
            catalog:
              previous.key === catalogKey ? previous.catalog : EMPTY_SPEECH_SYNTHESIS_CATALOG,
            failed: true,
            keys: null,
          }));
      },
    );
    return () => {
      abort.abort();
      keyRequestVersion.current++;
    };
  }, [prepared, inspectedProvider, catalogKey, catalogVersion]);
  const selectedModel =
    catalog.models.find((entry) => entry.id === model) ??
    (setupTarget ? catalog.models[0] : undefined);
  const install = inspectedProvider === "local" ? selectedModel?.install : undefined;
  // Keyed by environment and model, so switching models mid-download doesn't move the spinner.
  const installKey = JSON.stringify([inspectedEnvironmentId, selectedModel?.id]);
  const [installing, setInstalling] = useState<string | null>(null);
  const downloading =
    installing === installKey || install?.state === "downloading" || install?.state === "verifying";
  const wordTiming = setupTarget === null ? catalog.wordTimingModel : undefined;
  const wordTimingKey = JSON.stringify([settings.environmentId, WORD_TIMING_MODEL_ID]);
  const timingDownloading =
    installing === wordTimingKey ||
    wordTiming?.state === "downloading" ||
    wordTiming?.state === "verifying";
  // Waits for the catalog request in flight; refreshing again would abort it.
  const refreshing = catalogState.version !== catalogVersion;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Poll the environment's download progress while it runs.
  useEffect(() => {
    if ((!downloading && !timingDownloading) || refreshing) return;
    const timer = setTimeout(() => setCatalogVersion((value) => value + 1), 1_000);
    return () => clearTimeout(timer);
  }, [downloading, timingDownloading, refreshing]);
  const selectedTarget = selectedModel ? { id: selectedModel.id, key: installKey } : undefined;
  const changeInstall = (action: "download" | "cancel" | "remove", target = selectedTarget) => {
    if (!prepared || !target) return;
    const requestKey = target.key;
    const sourceVersion = installSourceVersion.current;
    const pendingSetup = setupTarget;
    if (action === "download") setInstalling(requestKey);
    setError("");
    void runSpeech(
      action === "download"
        ? downloadSpeechSynthesisModel(prepared, target.id)
        : action === "cancel"
          ? cancelSpeechSynthesisModelDownload(prepared, target.id)
          : removeSpeechSynthesisModel(prepared, target.id),
    )
      .then((updated) => {
        if (
          action === "download" &&
          pendingSetup?.provider === "local" &&
          sourceVersion === installSourceVersion.current &&
          updated?.models?.find((entry) => entry.id === target.id)?.install?.state === "installed"
        ) {
          change({
            provider: "local",
            environmentId: pendingSetup.environmentId,
            model: target.id,
            voice: "",
          });
        }
      })
      .catch((cause) => {
        if (sourceVersion !== installSourceVersion.current) return;
        if (isSpeechModelBusyError(cause)) {
          const busy = gt`Only one model can be downloaded or changed at a time. Wait for the current one to finish, then try again.`;
          setError((current) => current || busy);
          return;
        }
        setError(
          action === "download"
            ? (speechModelDownloadErrorDetail(cause) ??
                gt`Could not download the model. Check the environment’s connection and disk space.`)
            : gt`Could not change the model. Try again.`,
        );
      })
      .finally(() => {
        if (action === "download")
          setInstalling((current) => (current === requestKey ? null : current));
        setCatalogVersion((value) => value + 1);
      });
  };
  const installProgress =
    install?.downloaded === undefined ? 0 : Math.round((install.downloaded / install.size) * 100);
  const voiceChoices =
    settings.provider === "system"
      ? voices.map((voice) => ({ id: voice.identifier, name: voice.name }))
      : (selectedModel?.voices ?? []).map((voice) => ({
          id: voice,
          name: selectedModel?.voiceNames?.[voice] ?? voice,
        }));
  const providerEnvironment = environments.find(
    (environment) => environment.environmentId === settings.environmentId,
  );
  const catalogLoaded = catalogState.key === catalogKey;
  const keyProvider = catalogLoaded ? catalog.apiKeyProvider : null;
  const keySaved = keyProvider ? catalogState.keys?.[keyProvider] : undefined;
  const keyBlockedByPolicy = catalogLoaded && catalog.errorReason === "policy-blocked";
  const keyWarning =
    keyProvider && !keyBlockedByPolicy && !catalog.hostAuthAvailable && keySaved === false
      ? canManage
        ? gt`${{ environment: providerEnvironment?.label ?? gt`This environment` }} has no ${{ company: CLOUD_SPEECH_PROVIDER_NAMES[keyProvider] }} API key. Add one under Speech API key.`
        : gt`${{ environment: providerEnvironment?.label ?? gt`This environment` }} has no ${{ company: CLOUD_SPEECH_PROVIDER_NAMES[keyProvider] }} API key. Ask an administrator there to add one.`
      : "";
  // Only the preview's failure belongs here; a reply's shows where it was read.
  const previewError = state.id === "preview" ? state.error : undefined;
  const chooseEnvironmentProvider = async (
    provider: SpeechSynthesisProvider,
    environmentId: EnvironmentId,
  ) => {
    const label =
      environments.find((entry) => entry.environmentId === environmentId)?.label ??
      gt`this environment`;
    setSheet(null);
    switchAbort.current?.abort();
    switchAbort.current = null;
    keyRequestVersion.current++;
    installSourceVersion.current++;
    setSetupTarget(null);
    setKey("");
    setError("");
    if (settings.provider === provider && settings.environmentId === environmentId) return;
    const abort = new AbortController();
    switchAbort.current = abort;
    const targetPrepared = Option.getOrNull(
      appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
    );
    const canOperate = readEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
    const readiness = await checkSpeechProviderReadiness({
      prepared: targetPrepared,
      canUse: canOperate,
      provider,
      environmentLabel: label,
      signal: abort.signal,
      run: runSpeech,
    });
    if (abort.signal.aborted || switchAbort.current !== abort) return;
    if (readiness.status !== "ready") {
      if (
        canConfigureSpeechProvider(
          readiness,
          provider,
          targetPrepared !== null && canOperate,
          readEnvironmentScope(environmentId, AuthSettingsWriteScope),
        )
      ) {
        keyRequestVersion.current++;
        installSourceVersion.current++;
        setKey("");
        setSetupTarget({ provider, environmentId, version: installSourceVersion.current });
      }
      setError(readiness.message);
      return;
    }
    if (provider === "local") {
      change({ provider: "local", environmentId, model: readiness.model, voice: "" });
      return;
    }
    const company = cloudSpeechSynthesisCompanyName(provider);
    const supportsHostAuth = cloudSpeechSynthesisSupportsHostAuth(provider);
    const usesSharedApiKey = cloudSpeechSynthesisApiKeyProvider(provider) !== null;
    Dialog.confirm({
      title: gt`Read replies aloud with ${{ name: READ_ALOUD_LABELS[provider] }}?`,
      message: supportsHostAuth
        ? cloudSpeechSynthesisHostAuthSummary(company, label, usesSharedApiKey)
        : gt`Replies you play are sent to ${{ company }} through ${{ environment: label }}, which bills its API key. The key is shared with dictation.`,
      confirmText: gt`Use ${{ provider: READ_ALOUD_LABELS[provider] }}`,
      onConfirm: () => {
        if (abort.signal.aborted || switchAbort.current !== abort) return;
        change({ provider, environmentId, model: "", voice: "" });
      },
    });
  };
  const removeKey = () => {
    if (!prepared || !keyProvider) return;
    const requestVersion = ++keyRequestVersion.current;
    setError("");
    void runSpeech(setCloudSpeechKey(prepared, keyProvider, null)).then(
      () => {
        if (requestVersion !== keyRequestVersion.current) return;
        setError("");
        setKey("");
        setCatalogVersion((value) => value + 1);
      },
      () => {
        if (requestVersion === keyRequestVersion.current)
          setError(gt`Could not remove the API key.`);
      },
    );
  };
  return (
    <>
      <ListSection
        title={gt`Read aloud`}
        footer={gt`Hosted providers receive response text through your selected environment, use API billing, and share keys with dictation. A local model runs on that environment. Playback stops when you leave the thread.`}
      >
        <ListActionRow
          label={gt`Speech provider`}
          detail={
            settings.provider === "local"
              ? (providerEnvironment?.label ?? gt`Unavailable environment`)
              : settings.provider === "off"
                ? gt({ context: "read aloud disabled" })`Off`
                : settings.provider === "system"
                  ? gt`System voices`
                  : gt`${{ provider: READ_ALOUD_LABELS[settings.provider] }} via ${{ environment: providerEnvironment?.label ?? gt`unavailable environment` }}`
          }
          onPress={() => {
            setSheet("source");
          }}
        />
        {settings.provider !== "off" && (
          <>
            {!setupTarget &&
              settings.provider !== "system" &&
              catalog.supportsModelSelection &&
              catalog.models.length > 0 && (
                <ListActionRow
                  label={gt({ context: "text-to-speech model setting" })`Model`}
                  detail={selectedModel?.name || model || gt`Choose a model`}
                  onPress={() => setSheet("model")}
                />
              )}
            {(settings.provider === "system" ||
              (!setupTarget && catalog.supportsVoiceSelection && catalog.models.length > 0)) && (
              <ListActionRow
                label={gt({ context: "the speaker voice used to read text aloud" })`Voice`}
                detail={
                  voiceChoices.find((voice) => voice.id === settings.voice)?.name ||
                  settings.voice ||
                  gt({ context: "default voice" })`Default`
                }
                onPress={() => setSheet("voice")}
              />
            )}
            <ListActionRow
              label={gt`Speed`}
              detail={gt`${{ speed: speedFormat.format(settings.speed) }}×`}
              onPress={() => setSheet("speed")}
            />
            <ListToggleRow
              label={gt`Background playback`}
              value={settings.backgroundPlayback}
              onValueChange={(backgroundPlayback) => change({ backgroundPlayback })}
            />
            <ListToggleRow
              label={gt`Skip code blocks`}
              value={settings.skipCodeBlocks}
              onValueChange={(skipCodeBlocks) => change({ skipCodeBlocks })}
            />
            <ListActionRow
              label={
                state.id === "preview" && state.status !== "error"
                  ? gt`Stop preview`
                  : gt`Play preview`
              }
              onPress={() =>
                state.id === "preview" && state.status !== "error"
                  ? readAloudController.stop()
                  : void readAloudController.start(
                      "preview",
                      gt`This is T3 Code. Your agent’s response is ready to read aloud.`,
                      settings,
                    )
              }
            />
          </>
        )}
      </ListSection>
      {install && prepared && selectedModel && (
        <ListSection
          title={gt`Local model`}
          footer={gt`Runs on the selected environment, so replies are read without leaving it.`}
        >
          {downloading ? (
            <ListActionRow
              label={gt`Cancel ${{ name: selectedModel.name }} download`}
              detail={
                install.state === "verifying"
                  ? gt`Verifying…`
                  : gt`${{ percent: installProgress }}% downloaded`
              }
              disabled={!canManage}
              onPress={() => changeInstall("cancel")}
            />
          ) : install.state === "installed" ? (
            <ListActionRow
              label={gt`Remove ${{ name: selectedModel.name }}`}
              detail={gt`Installed`}
              tone="danger"
              disabled={!canManage}
              onPress={() => changeInstall("remove")}
            />
          ) : (
            <ListActionRow
              label={gt`Download ${{ name: selectedModel.name }}`}
              detail={gt`${{ size: Math.round(install.size / 1024 / 1024) }} MB`}
              disabled={!canManage}
              onPress={() => changeInstall("download")}
            />
          )}
        </ListSection>
      )}
      {wordTiming && prepared && settings.provider !== "off" && (
        <ListSection
          title={gt`Word timing`}
          footer={gt`Follows each spoken word exactly and starts reading right at the word you pick. Without it, the highlight is estimated. The model is for non-commercial use only.`}
        >
          {timingDownloading ? (
            <ListActionRow
              label={gt`Cancel word timing download`}
              detail={
                wordTiming.state === "verifying"
                  ? gt`Verifying…`
                  : gt`${{
                      percent:
                        wordTiming.downloaded === undefined
                          ? 0
                          : Math.round((wordTiming.downloaded / wordTiming.size) * 100),
                    }}% downloaded`
              }
              disabled={!canManage}
              onPress={() =>
                changeInstall("cancel", { id: WORD_TIMING_MODEL_ID, key: wordTimingKey })
              }
            />
          ) : wordTiming.state === "installed" ? (
            <ListActionRow
              label={gt`Delete the word timing model`}
              detail={gt`Installed`}
              tone="danger"
              disabled={!canManage}
              onPress={() =>
                changeInstall("remove", { id: WORD_TIMING_MODEL_ID, key: wordTimingKey })
              }
            />
          ) : (
            <ListActionRow
              label={gt`Download the word timing model`}
              detail={gt`${{ size: Math.round(wordTiming.size / 1024 / 1024) }} MB`}
              disabled={!canManage}
              onPress={() =>
                changeInstall("download", { id: WORD_TIMING_MODEL_ID, key: wordTimingKey })
              }
            />
          )}
        </ListSection>
      )}
      {cloud &&
        (setupTarget !== null || catalogLoaded) &&
        !keyBlockedByPolicy &&
        prepared &&
        canManage && (
          <ListSection
            title={gt`Speech API key`}
            footer={
              keySaved
                ? gt`Leave this empty to keep using the key already saved for dictation.`
                : undefined
            }
          >
            <View className="gap-3 p-4">
              {apiKeyProvider === "openrouter" && (
                <OpenRouterSignIn
                  prepared={prepared}
                  onSignedIn={() => {
                    if (setupTarget && setupTarget.version !== installSourceVersion.current) return;
                    setCatalogVersion((value) => value + 1);
                    if (setupTarget)
                      void chooseEnvironmentProvider(
                        setupTarget.provider,
                        setupTarget.environmentId,
                      );
                  }}
                />
              )}
              <TextInput
                accessibilityLabel={gt`Read-aloud API key`}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                textContentType="none"
                importantForAutofill="no"
                className="rounded-lg border border-border-subtle px-3 py-2 text-foreground"
                value={key}
                onChangeText={setKey}
              />
              <Button
                label={gt`Save key`}
                size="compact"
                disabled={!key.trim()}
                onPress={() => {
                  if (!apiKeyProvider) return;
                  const requestVersion = ++keyRequestVersion.current;
                  const pendingSetup = setupTarget;
                  setError("");
                  void runSpeech(setCloudSpeechKey(prepared, apiKeyProvider, key.trim())).then(
                    () => {
                      if (requestVersion !== keyRequestVersion.current) return;
                      setError("");
                      setKey("");
                      setCatalogVersion((value) => value + 1);
                      if (pendingSetup)
                        void chooseEnvironmentProvider(
                          pendingSetup.provider,
                          pendingSetup.environmentId,
                        );
                    },
                    () => {
                      if (requestVersion === keyRequestVersion.current)
                        setError(gt`Could not save the API key.`);
                    },
                  );
                }}
              />
              {keySaved && keyProvider && (
                <Button
                  label={gt`Remove shared API key`}
                  size="compact"
                  onPress={() =>
                    Dialog.confirm({
                      title: gt`Remove the ${{ company: CLOUD_SPEECH_PROVIDER_NAMES[keyProvider] }} key?`,
                      message: catalog.hostAuthAvailable
                        ? cloudSpeechSynthesisRemoveKeyHostAuthDescription(
                            CLOUD_SPEECH_PROVIDER_NAMES[keyProvider],
                            providerEnvironment?.label ?? gt`this environment`,
                          )
                        : gt`Everyone using ${{ company: CLOUD_SPEECH_PROVIDER_NAMES[keyProvider] }} for dictation or read aloud on ${{ environment: providerEnvironment?.label ?? gt`this environment` }} will lose access.`,
                      confirmText: gt`Remove key`,
                      destructive: true,
                      onConfirm: removeKey,
                    })
                  }
                />
              )}
            </View>
          </ListSection>
        )}
      {(error || keyWarning || catalogError || previewError) && (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error || keyWarning || catalogError || previewError}
        </Text>
      )}
      {sheet && (
        <Sheet
          title={
            sheet === "source"
              ? gt`Speech provider`
              : sheet === "model"
                ? gt({ context: "text-to-speech model setting" })`Model`
                : sheet === "speed"
                  ? gt`Speed`
                  : gt({ context: "the speaker voice used to read text aloud" })`Voice`
          }
          onClose={() => setSheet(null)}
        >
          {/* Starts below the sheet's translucent header, which otherwise covers the first row. */}
          <ScrollView
            contentInsetAdjustmentBehavior="automatic"
            keyboardShouldPersistTaps="handled"
            contentContainerClassName="gap-3 px-5 pt-2 pb-8"
          >
            {sheet === "source" ? (
              <>
                <ListSection>
                  {(["off", "system"] as const).map((provider) => (
                    <ListChoiceRow
                      key={provider}
                      label={
                        provider === "off"
                          ? gt({ context: "read aloud disabled" })`Off`
                          : gt`System voices`
                      }
                      selected={settings.provider === provider}
                      onPress={() => {
                        switchAbort.current?.abort();
                        switchAbort.current = null;
                        keyRequestVersion.current++;
                        installSourceVersion.current++;
                        setSetupTarget(null);
                        setError("");
                        change({ provider, model: "", voice: "", environmentId: null });
                        setSheet(null);
                      }}
                    />
                  ))}
                </ListSection>
                {environments.length > 0 && (
                  <ListSection title={gt`On an environment`}>
                    {environments.map((environment) => (
                      <ListChoiceRow
                        key={environment.environmentId}
                        leading={
                          <EnvironmentMachineSymbol
                            kind={resolveEnvironmentMachineKind(environment.serverConfig)}
                            size={22}
                            tintColorClassName="accent-icon-muted"
                          />
                        }
                        label={environment.label}
                        selected={
                          settings.provider === "local" &&
                          settings.environmentId === environment.environmentId
                        }
                        onPress={() =>
                          void chooseEnvironmentProvider("local", environment.environmentId)
                        }
                      />
                    ))}
                  </ListSection>
                )}
                {environments.map((environment) => (
                  <ListSection
                    key={environment.environmentId}
                    title={gt`Cloud via ${{ environment: environment.label }}`}
                  >
                    {CloudSpeechSynthesisProvider.literals.map((provider) => (
                      <ListChoiceRow
                        key={provider}
                        label={READ_ALOUD_LABELS[provider]}
                        selected={
                          settings.provider === provider &&
                          settings.environmentId === environment.environmentId
                        }
                        onPress={() =>
                          void chooseEnvironmentProvider(provider, environment.environmentId)
                        }
                      />
                    ))}
                  </ListSection>
                ))}
              </>
            ) : sheet === "speed" ? (
              <ListSection>
                {READ_ALOUD_SPEEDS.map((speed) => (
                  <ListChoiceRow
                    key={speed}
                    label={gt`${{ speed: speedFormat.format(speed) }}×`}
                    selected={settings.speed === speed}
                    onPress={() => {
                      change({ speed });
                      setSheet(null);
                    }}
                  />
                ))}
              </ListSection>
            ) : sheet === "model" ? (
              <CatalogPicker
                items={catalog.models}
                value={settings.model || catalog.defaultModel}
                onChange={(model) => {
                  change({ model: model.id, voice: "" });
                  setSheet(null);
                }}
                searchLabel={gt`Search speech models`}
                placeholder={gt`Search speech models`}
                empty={<T>No speech model matches.</T>}
                showAllLabel={(count) =>
                  gt`${plural({ count }, { one: part`Show all ${{ count }} models`, other: part`Show all ${{ count }} models` })}`
                }
                describe={(model) =>
                  model.install ? (model.recommended ? gt`Recommended` : undefined) : model.id
                }
              />
            ) : voiceChoices.length === 0 ? (
              <ListSection>
                <View className="p-4">
                  <TextInput
                    accessibilityLabel={gt`Read-aloud voice`}
                    placeholder={gt`Default voice`}
                    value={settings.voice}
                    onChangeText={(voice) => change({ voice })}
                    autoCapitalize="none"
                    autoCorrect={false}
                    className="rounded-lg border border-border-subtle px-3 py-2 text-foreground"
                  />
                </View>
                <ListChoiceRow
                  label={gt({ context: "default voice" })`Default`}
                  selected={!settings.voice}
                  onPress={() => {
                    change({ voice: "" });
                    setSheet(null);
                  }}
                />
              </ListSection>
            ) : (
              <CatalogPicker
                items={[
                  { id: "", name: gt({ context: "default voice" })`Default` },
                  ...voiceChoices,
                ]}
                value={settings.voice}
                onChange={(voice) => {
                  change({ voice: voice.id });
                  setSheet(null);
                }}
                searchLabel={gt`Search voices`}
                placeholder={gt`Search voices`}
                empty={<T>No voice matches.</T>}
                showAllLabel={(count) =>
                  gt`${plural({ count }, { one: part`Show all ${{ count }} voices`, other: part`Show all ${{ count }} voices` })}`
                }
                describe={() => undefined}
              />
            )}
          </ScrollView>
        </Sheet>
      )}
    </>
  );
}
