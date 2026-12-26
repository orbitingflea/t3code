import { selectableSpeechModels } from "@t3tools/client-runtime/fork/speech-provider-readiness";
import {
  filterLocalSystemVoices,
  resolveSpokenCallSpeechSettings,
} from "@t3tools/client-runtime/fork/spoken-call-speech";
import { getSpeechSynthesisModels } from "@t3tools/client-runtime/voice-input";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
  READ_ALOUD_LABELS,
  READ_ALOUD_SPEEDS,
  type ReadAloudSettings,
  type SpeechSynthesisCatalog,
  type SpeechSynthesisProvider,
} from "@t3tools/contracts/readAloud";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { SlidersHorizontalIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "../../components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../../components/ui/popover";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { Switch } from "../../components/ui/switch";
import {
  getClientSettings,
  updateClientSettings,
  useClientSettings,
} from "../../hooks/useSettings";
import { runEnvironmentSpeech } from "../../speech/runEnvironmentSpeech";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { useSpeechProviderReadiness } from "../speechSynthesis/speechProviderReadiness";
import type { WebLiveVoiceSession } from "./liveVoiceSession";

type ActiveSpeechProvider = Exclude<ReadAloudSettings["provider"], "off">;

const PREFERRED_PROVIDER_ORDER: ReadonlyArray<ActiveSpeechProvider> = [
  "openai-realtime",
  "google-chirp",
  "local",
  "system",
];

const SPOKEN_CALL_PROVIDERS: ReadonlyArray<ActiveSpeechProvider> = [
  ...PREFERRED_PROVIDER_ORDER,
  ...(Object.keys(READ_ALOUD_LABELS) as ReadonlyArray<ReadAloudSettings["provider"]>).filter(
    (provider): provider is ActiveSpeechProvider =>
      provider !== "off" && !PREFERRED_PROVIDER_ORDER.includes(provider),
  ),
];

const DEFAULT_VOICE_VALUE = "__default__";

export function SpokenCallSettingsPopover(props: {
  readonly environmentId: EnvironmentId;
  readonly controller: WebLiveVoiceSession;
  readonly triggerSize: "icon-xs" | "icon-sm-pill";
  readonly side: "top" | "bottom";
}) {
  const [open, setOpen] = useState(false);
  const [pendingSwitch, setPendingSwitch] = useState<{
    readonly provider: SpeechSynthesisProvider | null;
    readonly id: number;
  }>({ provider: null, id: 0 });
  const clearPendingSwitch = () =>
    setPendingSwitch((previous) => ({ provider: null, id: previous.id }));
  const readAloud = useClientSettings((value) => value.readAloud);
  const voiceCallPauseMicWhileSpeaking = useClientSettings(
    (value) => value.voiceCallPauseMicWhileSpeaking,
  );
  const effective = resolveSpokenCallSpeechSettings({
    settings: readAloud,
    boundEnvironmentId: props.environmentId,
  });

  const activeProvider: ActiveSpeechProvider =
    effective.provider === "off" ? "system" : effective.provider;
  const speechEnvironmentId = effective.environmentId ?? props.environmentId;
  const targetEnvironmentId = activeProvider === "system" ? null : speechEnvironmentId;
  const preparedOption = usePreparedConnection(speechEnvironmentId);
  const prepared = Option.getOrNull(preparedOption);
  const canUse = useEnvironmentScope(speechEnvironmentId, AuthOrchestrationOperateScope);
  const connected = canUse && prepared !== null;

  const [catalogState, setCatalogState] = useState<{
    readonly key: string;
    readonly catalog: SpeechSynthesisCatalog;
  }>({
    key: "",
    catalog: EMPTY_SPEECH_SYNTHESIS_CATALOG,
  });
  const [systemVoices, setSystemVoices] = useState<ReadonlyArray<SpeechSynthesisVoice>>([]);

  const catalogKey =
    open && connected && activeProvider !== "system" && targetEnvironmentId
      ? `${targetEnvironmentId}:${activeProvider}`
      : "";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads speech models/voices for the selected provider while the popover is open
  useEffect(() => {
    if (!catalogKey || !prepared || activeProvider === "system") return;
    const abort = new AbortController();
    void runEnvironmentSpeech(getSpeechSynthesisModels(prepared, activeProvider), {
      signal: abort.signal,
    }).then(
      (catalog) => {
        if (!abort.signal.aborted) {
          setCatalogState({ key: catalogKey, catalog });
        }
      },
      () => {
        if (!abort.signal.aborted) {
          setCatalogState({ key: catalogKey, catalog: EMPTY_SPEECH_SYNTHESIS_CATALOG });
        }
      },
    );
    return () => abort.abort();
  }, [activeProvider, catalogKey, prepared]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to browser speechSynthesis voice list while system voice settings are open
  useEffect(() => {
    if (!open || activeProvider !== "system" || typeof speechSynthesis === "undefined") return;
    const syncVoices = () => setSystemVoices(speechSynthesis.getVoices());
    syncVoices();
    speechSynthesis.addEventListener("voiceschanged", syncVoices);
    return () => speechSynthesis.removeEventListener("voiceschanged", syncVoices);
  }, [activeProvider, open]);

  const catalog =
    catalogState.key === catalogKey ? catalogState.catalog : EMPTY_SPEECH_SYNTHESIS_CATALOG;
  const selectableModels = selectableSpeechModels(catalog);
  const activeModel = effective.model || catalog.defaultModel;
  const modelEntry = selectableModels.find((entry) => entry.id === activeModel);
  const visibleSystemVoices =
    readAloud.provider === "off" ? filterLocalSystemVoices(systemVoices) : systemVoices;
  const voices =
    activeProvider === "system"
      ? visibleSystemVoices.map((voice) => ({ id: voice.voiceURI, name: voice.name }))
      : (modelEntry?.voices ?? []).map((voice) => ({
          id: voice,
          name: modelEntry?.voiceNames?.[voice] ?? voice,
        }));

  const updateReadAloud = (patch: Partial<ReadAloudSettings>) => {
    void updateClientSettings({
      readAloud: {
        ...getClientSettings().readAloud,
        ...patch,
      },
    }).finally(() => {
      props.controller.notifySpeechSettingsChanged();
    });
  };

  const effectiveVoice =
    activeProvider === "system" &&
    readAloud.provider === "off" &&
    effective.voice.length > 0 &&
    !visibleSystemVoices.some((voice) => voice.voiceURI === effective.voice)
      ? ""
      : effective.voice;
  const selectedVoiceValue = effectiveVoice.length > 0 ? effectiveVoice : DEFAULT_VOICE_VALUE;
  const selectedVoiceLabel =
    effectiveVoice.length > 0
      ? (voices.find((entry) => entry.id === effectiveVoice)?.name ?? effectiveVoice)
      : "Default";
  const pauseMicForced = activeProvider === "system";
  const environmentLabel = prepared?.label ?? "this environment";
  const pendingProvider = pendingSwitch.provider;
  const applyProvider = (
    provider: SpeechSynthesisProvider,
    result: { readonly model: string; readonly catalog?: SpeechSynthesisCatalog },
  ) => {
    if (result.catalog) {
      setCatalogState({ key: `${speechEnvironmentId}:${provider}`, catalog: result.catalog });
    }
    clearPendingSwitch();
    updateReadAloud({
      provider,
      environmentId: speechEnvironmentId,
      model: result.model,
      voice: "",
    });
  };
  const { readiness: pendingReadiness, retry: retryPendingReadiness } = useSpeechProviderReadiness({
    prepared: open ? prepared : null,
    canUse: open && canUse,
    provider: open ? pendingProvider : null,
    environmentLabel,
    requestId: pendingSwitch.id,
    onResolved: (provider, result) => {
      if (provider === "local" && result.status === "ready") applyProvider(provider, result);
    },
  });

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (!nextOpen) clearPendingSwitch();
      }}
    >
      <SharedTooltipTrigger
        render={
          <PopoverTrigger
            render={
              <Button
                type="button"
                size={props.triggerSize}
                variant="ghost"
                aria-label="Voice call audio settings"
                className="shrink-0"
              />
            }
          />
        }
        label="Call audio settings"
      >
        <SlidersHorizontalIcon />
      </SharedTooltipTrigger>
      <PopoverPopup side={props.side} align="end" width="sm" padding="compact">
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">Speech engine</span>
            <Select
              value={pendingProvider ?? activeProvider}
              onValueChange={(value) => {
                if (!value) return;
                const provider = value as ActiveSpeechProvider;
                if (provider === activeProvider) {
                  clearPendingSwitch();
                  return;
                }
                if (provider === "system") {
                  clearPendingSwitch();
                  updateReadAloud({
                    provider: "system",
                    environmentId: null,
                    model: "",
                    voice: "",
                  });
                  return;
                }
                setPendingSwitch((previous) => ({ provider, id: previous.id + 1 }));
              }}
            >
              <SelectTrigger size="sm" aria-label="Voice call speech engine">
                <SelectValue>{READ_ALOUD_LABELS[pendingProvider ?? activeProvider]}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {SPOKEN_CALL_PROVIDERS.map((provider) => (
                  <SelectItem key={provider} value={provider}>
                    {READ_ALOUD_LABELS[provider]}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>

          {pendingProvider && pendingReadiness ? (
            <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/40 p-2">
              {pendingReadiness.status === "checking" ? (
                <p role="status" className="text-xs text-muted-foreground">
                  Checking {READ_ALOUD_LABELS[pendingProvider]} on {environmentLabel}…
                </p>
              ) : pendingReadiness.status === "ready" ? (
                <p className="text-xs text-muted-foreground">
                  Send replies to {READ_ALOUD_LABELS[pendingProvider]} via {environmentLabel}?
                </p>
              ) : (
                <p role="alert" className="text-xs text-destructive">
                  {pendingReadiness.message}
                </p>
              )}
              <div className="flex items-center justify-end gap-1.5">
                <Button type="button" size="xs" variant="ghost" onClick={clearPendingSwitch}>
                  Cancel
                </Button>
                {connected &&
                (pendingReadiness.status === "error" ||
                  pendingReadiness.status === "unavailable") ? (
                  <Button type="button" size="xs" variant="outline" onClick={retryPendingReadiness}>
                    Retry
                  </Button>
                ) : null}
                {pendingProvider !== "local" && connected && pendingReadiness.status === "ready" ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="default"
                    onClick={() => applyProvider(pendingProvider, pendingReadiness)}
                  >
                    Use {READ_ALOUD_LABELS[pendingProvider]}
                  </Button>
                ) : null}
              </div>
            </div>
          ) : (
            <>
              {activeProvider !== "system" &&
              catalog.supportsModelSelection &&
              selectableModels.length > 0 ? (
                <div className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-muted-foreground">Model</span>
                  <Select
                    value={activeModel}
                    onValueChange={(value) => {
                      if (!value || value === activeModel) return;
                      updateReadAloud({ model: value, voice: "" });
                    }}
                  >
                    <SelectTrigger size="sm" aria-label="Voice call speech model">
                      <SelectValue>{modelEntry?.name ?? activeModel}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {selectableModels.map((model) => (
                        <SelectItem key={model.id} value={model.id}>
                          {model.name}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              ) : null}

              {voices.length > 0 ? (
                <div className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-muted-foreground">Voice</span>
                  <Select
                    key={voices.map((voice) => voice.id).join("\0")}
                    value={selectedVoiceValue}
                    onValueChange={(value) => {
                      if (!value || value === selectedVoiceValue) return;
                      updateReadAloud({
                        voice: value === DEFAULT_VOICE_VALUE ? "" : value,
                        ...(activeProvider === "system" ? { environmentId: null, model: "" } : {}),
                      });
                    }}
                  >
                    <SelectTrigger size="sm" aria-label="Voice call voice">
                      <SelectValue>{selectedVoiceLabel}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value={DEFAULT_VOICE_VALUE}>Default</SelectItem>
                      {voices.map((voice) => (
                        <SelectItem key={voice.id} value={voice.id}>
                          {voice.name}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              ) : null}

              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-muted-foreground">Speed</span>
                <Select
                  value={String(effective.speed)}
                  onValueChange={(value) => {
                    if (!value) return;
                    updateReadAloud({ speed: Number(value) });
                  }}
                >
                  <SelectTrigger size="sm" aria-label="Voice call speech speed">
                    <SelectValue>{effective.speed}×</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {READ_ALOUD_SPEEDS.map((speed) => (
                      <SelectItem key={speed} value={String(speed)}>
                        {speed}×
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>

              <label className="flex items-center justify-between gap-3 border-t border-border pt-2.5 text-xs font-medium text-foreground">
                <span className="flex flex-col">
                  <span>Pause mic while speaking</span>
                  {pauseMicForced ? (
                    <span className="font-normal text-muted-foreground">
                      Always on for system voice
                    </span>
                  ) : null}
                </span>
                <Switch
                  size="sm"
                  checked={pauseMicForced || voiceCallPauseMicWhileSpeaking}
                  disabled={pauseMicForced}
                  aria-label="Pause mic while speaking"
                  onCheckedChange={(checked) => {
                    void updateClientSettings({
                      voiceCallPauseMicWhileSpeaking: checked,
                    }).finally(() => {
                      props.controller.notifySpeechSettingsChanged();
                    });
                  }}
                />
              </label>
            </>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
