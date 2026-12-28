import { selectableSpeechModels } from "@t3tools/client-runtime/fork/speech-provider-readiness";
import {
  activeSpokenCallEngine,
  spokenCallEngines,
  type SpokenCallEngine,
  type SpokenCallSpeechProvider,
} from "@t3tools/client-runtime/fork/spoken-call-engines";
import {
  filterLocalSystemVoices,
  mergeReadAloudSettingsUpdate,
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
import {
  getClientSettings,
  updateClientSettings,
  useClientSettings,
} from "../../hooks/useSettings";
import { runEnvironmentSpeech } from "../../speech/runEnvironmentSpeech";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { useSpeechProviderReadiness } from "../speechSynthesis/speechProviderReadiness";
import { useServerDefaultSpeechSynthesis } from "../speechSynthesis/useEffectiveReadAloud";
import type { WebLiveVoiceSession } from "./liveVoiceSession";

const PREFERRED_PROVIDER_ORDER: ReadonlyArray<SpokenCallSpeechProvider> = [
  "openai-realtime",
  "google-chirp",
  "local",
  "system",
];

const SPOKEN_CALL_ENGINES = spokenCallEngines<SpokenCallSpeechProvider>([
  ...PREFERRED_PROVIDER_ORDER,
  ...(Object.keys(READ_ALOUD_LABELS) as ReadonlyArray<ReadAloudSettings["provider"]>).filter(
    (provider): provider is SpokenCallSpeechProvider =>
      provider !== "off" && !PREFERRED_PROVIDER_ORDER.includes(provider),
  ),
]);

const DEFAULT_VOICE_VALUE = "__default__";

function CallSettingRow(props: {
  readonly label: string;
  readonly ariaLabel: string;
  readonly value: string;
  readonly valueLabel: string;
  readonly options: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  readonly disabled?: boolean;
  readonly onChange: (value: string) => void;
}) {
  return (
    <Select
      value={props.value}
      disabled={props.disabled}
      onValueChange={(value) => {
        if (value) props.onChange(value);
      }}
    >
      <SelectTrigger
        variant="ghost"
        size="sm"
        className="w-full pointer-coarse:min-h-11"
        aria-label={props.ariaLabel}
      >
        <span className="shrink-0 text-foreground">{props.label}</span>
        <SelectValue className="text-right">{props.valueLabel}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        {props.options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

export function SpokenCallSettingsPopover(props: {
  readonly environmentId: EnvironmentId;
  readonly controller: WebLiveVoiceSession;
  readonly triggerSize: "icon-xs" | "icon-sm-pill";
  readonly side: "top" | "bottom";
}) {
  const [open, setOpen] = useState(false);
  const [pendingSwitch, setPendingSwitch] = useState<{
    readonly engine: SpokenCallEngine<SpeechSynthesisProvider> | null;
    readonly id: number;
  }>({ engine: null, id: 0 });
  const clearPendingSwitch = () =>
    setPendingSwitch((previous) => ({ engine: null, id: previous.id }));
  const readAloud = useClientSettings((value) => value.readAloud);
  const serverDefault = useServerDefaultSpeechSynthesis(props.environmentId);
  const effective = resolveSpokenCallSpeechSettings({
    settings: readAloud,
    boundEnvironmentId: props.environmentId,
    serverDefault,
  });

  const activeEngine = activeSpokenCallEngine(effective);
  const activeProvider = activeEngine.provider;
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
  const visibleSystemVoices = effective.localSystemVoiceOnly
    ? filterLocalSystemVoices(systemVoices)
    : systemVoices;
  const voices =
    activeProvider === "system"
      ? visibleSystemVoices.map((voice) => ({ id: voice.voiceURI, name: voice.name }))
      : (modelEntry?.voices ?? []).map((voice) => ({
          id: voice,
          name: modelEntry?.voiceNames?.[voice] ?? voice,
        }));

  const updateReadAloud = (patch: Partial<ReadAloudSettings>) => {
    void updateClientSettings({
      readAloud: mergeReadAloudSettingsUpdate(getClientSettings().readAloud, effective, patch),
    }).finally(() => {
      props.controller.notifySpeechSettingsChanged();
    });
  };

  const effectiveVoice =
    activeProvider === "system" &&
    effective.localSystemVoiceOnly &&
    effective.voice.length > 0 &&
    !visibleSystemVoices.some((voice) => voice.voiceURI === effective.voice)
      ? ""
      : effective.voice;
  const selectedVoiceValue = effectiveVoice.length > 0 ? effectiveVoice : DEFAULT_VOICE_VALUE;
  const selectedVoiceLabel =
    effectiveVoice.length > 0
      ? (voices.find((entry) => entry.id === effectiveVoice)?.name ?? effectiveVoice)
      : "Default";
  const environmentLabel = prepared?.label ?? "this environment";
  const pendingEngine = pendingSwitch.engine;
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
    provider: open ? (pendingEngine?.provider ?? null) : null,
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
      <PopoverPopup side={props.side} align="end" width="md" padding="compact">
        <div className="flex flex-col">
          <CallSettingRow
            label="Engine"
            ariaLabel="Voice call speech engine"
            value={(pendingEngine ?? activeEngine).id}
            valueLabel={(pendingEngine ?? activeEngine).label}
            options={SPOKEN_CALL_ENGINES.map(({ id, label }) => ({ value: id, label }))}
            onChange={(value) => {
              const engine = SPOKEN_CALL_ENGINES.find((entry) => entry.id === value);
              if (!engine) return;
              const { provider, model } = engine;
              if (provider === activeProvider) {
                clearPendingSwitch();
                if (engine.id !== activeEngine.id) updateReadAloud({ model });
                return;
              }
              if (provider === "system") {
                clearPendingSwitch();
                updateReadAloud({ provider: "system", environmentId: null, model: "", voice: "" });
                return;
              }
              setPendingSwitch((previous) => ({
                engine: { ...engine, provider },
                id: previous.id + 1,
              }));
            }}
          />

          {pendingEngine && pendingReadiness ? (
            <div className="mt-1 flex flex-col gap-2 rounded-md border border-border bg-muted/40 p-2">
              {pendingReadiness.status === "checking" ? (
                <p role="status" className="text-xs text-muted-foreground">
                  Checking {pendingEngine.label} on {environmentLabel}…
                </p>
              ) : pendingReadiness.status === "ready" ? (
                <p className="text-xs text-muted-foreground">
                  Send replies to {pendingEngine.label} via {environmentLabel}?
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
                {pendingEngine.provider !== "local" &&
                connected &&
                pendingReadiness.status === "ready" ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="default"
                    onClick={() =>
                      applyProvider(pendingEngine.provider, {
                        ...pendingReadiness,
                        model: pendingEngine.model,
                      })
                    }
                  >
                    Use {pendingEngine.label}
                  </Button>
                ) : null}
              </div>
            </div>
          ) : (
            <>
              <CallSettingRow
                key={voices.map((voice) => voice.id).join("\0")}
                label="Voice"
                ariaLabel="Voice call voice"
                value={selectedVoiceValue}
                valueLabel={selectedVoiceLabel}
                disabled={voices.length === 0}
                options={[
                  { value: DEFAULT_VOICE_VALUE, label: "Default" },
                  ...voices.map((voice) => ({ value: voice.id, label: voice.name })),
                ]}
                onChange={(value) => {
                  if (value === selectedVoiceValue) return;
                  updateReadAloud({
                    voice: value === DEFAULT_VOICE_VALUE ? "" : value,
                    ...(activeProvider === "system" ? { environmentId: null, model: "" } : {}),
                  });
                }}
              />
              <CallSettingRow
                label="Speed"
                ariaLabel="Voice call speech speed"
                value={String(effective.speed)}
                valueLabel={`${effective.speed}×`}
                options={READ_ALOUD_SPEEDS.map((speed) => ({
                  value: String(speed),
                  label: `${speed}×`,
                }))}
                onChange={(value) => updateReadAloud({ speed: Number(value) })}
              />
            </>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
