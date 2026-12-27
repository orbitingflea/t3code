import { useAtomValue } from "@effect/atom-react";
import { checkAnySpeechProviderReadiness } from "@t3tools/client-runtime/fork/speech-provider-readiness";
import {
  mergeReadAloudSettingsUpdate,
  resolveSpokenCallSpeechSettings,
  selectServerDefaultSpeechSynthesis,
} from "@t3tools/client-runtime/fork/spoken-call-speech";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  CloudSpeechSynthesisProvider,
  READ_ALOUD_LABELS,
  READ_ALOUD_SPEEDS,
  type ReadAloudSettings,
  type SpeechSynthesisCatalog,
  type SpeechSynthesisProvider,
} from "@t3tools/contracts/readAloud";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useEffect, useRef } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { Preferences } from "../../state/preferences.logic.ts";
import {
  preferencesAtom,
  preferencesLoadedAtom,
  readPreferences,
  savePreferences,
} from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  connectedEnvironmentIdsAtom,
  environmentServerConfigsAtom,
} from "../../state/threadList.ts";
import { liveVoiceConnectionAtom, replyVoicesAtom, runSpeech } from "../../state/voice.ts";
import { chooseOption, confirmAlert, showAlert } from "../../ui/uikit.ts";
import { liveVoiceSession } from "./liveVoiceSession.ts";

// Local models are left out: this app can neither download one nor pick an installed one.
type Engine = "system" | CloudSpeechSynthesisProvider;
type ActiveEngine = "system" | SpeechSynthesisProvider;

const FIRST_ENGINES = ["system", "openai-realtime", "google-chirp"] as const;
const ENGINES: ReadonlyArray<Engine> = [
  ...FIRST_ENGINES,
  ...CloudSpeechSynthesisProvider.literals.filter(
    (provider) => provider !== "openai-realtime" && provider !== "google-chirp",
  ),
];
const isCloudEngine = Schema.is(CloudSpeechSynthesisProvider);

export async function saveVoiceCallPreferences(patch: Partial<Preferences>) {
  try {
    await savePreferences(patch);
  } catch {
    void showAlert(mNow(msg("Could not save settings")), "");
  }
  liveVoiceSession.notifySpeechSettingsChanged();
}

interface ReplySpeechOption {
  readonly id: string;
  readonly title: string;
  readonly value: string;
  readonly disabled: boolean;
  readonly choose: () => Promise<void>;
}

/**
 * The engine, voice and speed that read a voice call's replies aloud. A cloud engine and its voices
 * come from `callEnvironmentId`, or from any connected environment outside a call.
 */
export function useReplySpeechOptions(
  callEnvironmentId?: EnvironmentId,
): ReadonlyArray<ReplySpeechOption> {
  const m = useMessages();
  const { readAloud } = useAtomValue(preferencesAtom);
  const loaded = useAtomValue(preferencesLoadedAtom);
  const connectedIds = useAtomValue(connectedEnvironmentIdsAtom);
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const resolveEffective = (stored: ReadAloudSettings) => {
    const serverDefault = selectServerDefaultSpeechSynthesis({
      environments: appAtomRegistry.get(connectedEnvironmentIdsAtom).map((environmentId) => ({
        environmentId,
        defaultSpeechSynthesis: appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)
          ?.settings.defaultSpeechSynthesis,
      })),
      preferredEnvironmentId: callEnvironmentId,
    });
    return serverDefault
      ? resolveSpokenCallSpeechSettings({
          settings: stored,
          boundEnvironmentId: serverDefault.environmentId,
          serverDefault: serverDefault.config,
        })
      : stored;
  };
  const serverDefault = selectServerDefaultSpeechSynthesis({
    environments: connectedIds.map((environmentId) => ({
      environmentId,
      defaultSpeechSynthesis: serverConfigs.get(environmentId)?.settings.defaultSpeechSynthesis,
    })),
    preferredEnvironmentId: callEnvironmentId,
  });
  const effective = serverDefault
    ? resolveSpokenCallSpeechSettings({
        settings: readAloud,
        boundEnvironmentId: serverDefault.environmentId,
        serverDefault: serverDefault.config,
      })
    : readAloud;
  const engine: ActiveEngine = effective.provider === "off" ? "system" : effective.provider;
  const voicesAtom = replyVoicesAtom({
    provider: engine === "system" ? null : engine,
    environmentId: callEnvironmentId ?? null,
  });
  const voiceCatalog = useAtomValue(voicesAtom);
  const catalog = AsyncResult.getOrElse(voiceCatalog, () => null);
  const modelIn = (from: SpeechSynthesisCatalog | null) =>
    from?.models.find((candidate) => candidate.id === (effective.model || from.defaultModel));
  const voiceName = (voice: string, model = modelIn(catalog)) =>
    voice === "" ? m(msg("Default")) : (model?.voiceNames?.[voice] ?? voice);
  const engineLabel = (value: ActiveEngine) =>
    value === "system" ? m(msg("This device")) : READ_ALOUD_LABELS[value];

  const saveSpeech = (patch: Partial<ReadAloudSettings>) => {
    const stored = readPreferences().readAloud;
    return saveVoiceCallPreferences({
      readAloud: mergeReadAloudSettingsUpdate(stored, resolveEffective(stored), patch, {
        keepEnvironmentUnbound: true,
      }),
    });
  };

  const mountedRef = useRef(true);
  const engineAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      engineAbortRef.current?.abort();
    };
  }, []);

  const chooseEngine = async () => {
    const index = await chooseOption(
      m(msg("Reply voice")),
      ENGINES.map((value) => ({ title: engineLabel(value), selected: value === engine })),
    );
    const next = ENGINES[index];
    if (next === undefined) return;
    engineAbortRef.current?.abort();
    engineAbortRef.current = null;
    if (next === engine) return;
    if (isCloudEngine(next)) {
      const abort = new AbortController();
      engineAbortRef.current = abort;
      const environmentIds =
        callEnvironmentId === undefined
          ? appAtomRegistry.get(connectedEnvironmentIdsAtom)
          : [callEnvironmentId];
      const connections = environmentIds
        .map((environmentId) => appAtomRegistry.get(liveVoiceConnectionAtom(environmentId)))
        .filter((prepared) => prepared !== null);
      const readiness = await checkAnySpeechProviderReadiness({
        connections,
        provider: next,
        signal: abort.signal,
        run: runSpeech,
      });
      if (!mountedRef.current || abort.signal.aborted || engineAbortRef.current !== abort) return;
      if (readiness.status !== "ready") {
        void showAlert(READ_ALOUD_LABELS[next], readiness.message);
        return;
      }
      const provider = READ_ALOUD_LABELS[next];
      const confirmed = await confirmAlert({
        title: m(msg`Use ${{ provider }} for replies?`),
        message: m(
          msg`The environment you call sends the text of its spoken replies to ${{ provider }}, using its own account there.`,
        ),
        confirmTitle: m(msg`Use ${{ provider }}`),
      });
      if (
        !confirmed ||
        !mountedRef.current ||
        abort.signal.aborted ||
        engineAbortRef.current !== abort
      )
        return;
    }
    // Without an environment of its own, the setting follows the one each call is on.
    await saveSpeech({ provider: next, environmentId: null, model: "", voice: "" });
  };

  const chooseVoice = async () => {
    if (voiceCatalog.waiting) return;
    if (catalog === null && !AsyncResult.isFailure(voiceCatalog)) {
      void showAlert(m(msg("Environment not connected")), "");
      return;
    }
    let model = modelIn(catalog);
    if (!model?.voices.length) {
      // What was missing, such as an API key, may have been added since.
      const result = await executeAtomQuery(appAtomRegistry, voicesAtom, {
        refresh: true,
        reportFailure: false,
      });
      const currentProvider = resolveEffective(readPreferences().readAloud).provider;
      if (
        !mountedRef.current ||
        (currentProvider === "off" ? "system" : currentProvider) !== engine
      )
        return;
      const fresh = AsyncResult.getOrElse(result, () => null);
      model = modelIn(fresh);
      if (!model?.voices.length) {
        void showAlert(m(msg("Could not load voices")), fresh?.error ?? "");
        return;
      }
    }
    const voices = ["", ...model.voices];
    const index = await chooseOption(
      m(msg({ context: "speech voice" })`Voice`),
      voices.map((voice) => ({
        title: voiceName(voice, model),
        selected: voice === effective.voice,
      })),
    );
    const voice = voices[index];
    const currentProvider = resolveEffective(readPreferences().readAloud).provider;
    if (
      voice !== undefined &&
      (currentProvider === "off" ? "system" : currentProvider) === engine
    ) {
      await saveSpeech({ voice });
    }
  };

  const chooseSpeed = async () => {
    const index = await chooseOption(
      m(msg("Speech speed")),
      READ_ALOUD_SPEEDS.map((speed) => ({
        title: `${speed}×`,
        selected: speed === readAloud.speed,
      })),
    );
    const speed = READ_ALOUD_SPEEDS[index];
    if (speed !== undefined) await saveSpeech({ speed });
  };

  return [
    {
      id: "engine",
      title: m(msg("Reply voice")),
      value: engineLabel(engine),
      disabled: !loaded,
      choose: chooseEngine,
    },
    ...(engine === "system"
      ? []
      : [
          {
            id: "voice",
            title: m(msg({ context: "speech voice" })`Voice`),
            value: voiceName(effective.voice),
            disabled: !loaded || voiceCatalog.waiting,
            choose: chooseVoice,
          },
        ]),
    {
      id: "speed",
      title: m(msg("Speech speed")),
      value: `${readAloud.speed}×`,
      disabled: !loaded,
      choose: chooseSpeed,
    },
  ];
}
