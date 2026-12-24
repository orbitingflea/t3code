import { useAtomValue } from "@effect/atom-react";
import {
  CloudSpeechSynthesisProvider,
  READ_ALOUD_LABELS,
  READ_ALOUD_SPEEDS,
  type ReadAloudSettings,
} from "@t3tools/contracts/readAloud";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import type { Preferences } from "../../state/preferences.logic.ts";
import {
  preferencesAtom,
  preferencesLoadedAtom,
  readPreferences,
  savePreferences,
} from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { replyVoicesAtom } from "../../state/voice.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { chooseOption, confirmAlert, showAlert } from "../../ui/uikit.ts";
import { liveVoiceSession } from "../voice/liveVoiceSession.ts";
import { ToggleRow } from "./controls.tsx";

// Local models are left out: this app can neither download one nor pick an installed one.
type Engine = "system" | CloudSpeechSynthesisProvider;

const FIRST_ENGINES = ["system", "openai-realtime", "google-chirp"] as const;
const ENGINES: ReadonlyArray<Engine> = [
  ...FIRST_ENGINES,
  ...CloudSpeechSynthesisProvider.literals.filter(
    (provider) => provider !== "openai-realtime" && provider !== "google-chirp",
  ),
];
const isCloudEngine = Schema.is(CloudSpeechSynthesisProvider);

/** How a voice call reads the agent's replies aloud. */
export function VoiceCallSection() {
  const m = useMessages();
  const { readAloud, voiceCallPauseMicWhileSpeaking } = useAtomValue(preferencesAtom);
  const loaded = useAtomValue(preferencesLoadedAtom);
  const engine: Engine = isCloudEngine(readAloud.provider) ? readAloud.provider : "system";
  const voicesAtom = replyVoicesAtom(engine === "system" ? null : engine);
  const voiceCatalog = useAtomValue(voicesAtom);
  const catalog = AsyncResult.getOrElse(voiceCatalog, () => null);
  const voiceModel = catalog?.models.find(
    (candidate) => candidate.id === (readAloud.model || catalog.defaultModel),
  );
  const voiceName = (voice: string) =>
    voice === "" ? m(msg("Default")) : (voiceModel?.voiceNames?.[voice] ?? voice);
  const engineLabel = (value: Engine) =>
    value === "system" ? m(msg("This device")) : READ_ALOUD_LABELS[value];

  const save = async (patch: Partial<Preferences>) => {
    try {
      await savePreferences(patch);
    } catch {
      void showAlert(m(msg("Could not save settings")), "");
    }
    liveVoiceSession.notifySpeechSettingsChanged();
  };
  const saveSpeech = (patch: Partial<ReadAloudSettings>) =>
    save({ readAloud: { ...readPreferences().readAloud, ...patch } });

  const chooseEngine = async () => {
    const index = await chooseOption(
      m(msg("Reply voice")),
      ENGINES.map((value) => ({ title: engineLabel(value), selected: value === engine })),
    );
    const next = ENGINES[index];
    if (next === undefined || next === engine) return;
    if (isCloudEngine(next)) {
      const provider = READ_ALOUD_LABELS[next];
      const confirmed = await confirmAlert({
        title: m(msg`Use ${{ provider }} for replies?`),
        message: m(
          msg`The environment you call sends the text of its spoken replies to ${{ provider }}, using its own account there.`,
        ),
        confirmTitle: m(msg`Use ${{ provider }}`),
      });
      if (!confirmed) return;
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
    if (voiceModel === undefined || voiceModel.voices.length === 0) {
      appAtomRegistry.refresh(voicesAtom);
      void showAlert(m(msg("Could not load voices")), catalog?.error ?? "");
      return;
    }
    const voices = ["", ...voiceModel.voices];
    const index = await chooseOption(
      m(msg({ context: "speech voice" })`Voice`),
      voices.map((voice) => ({
        title: voiceName(voice),
        selected: voice === readAloud.voice,
      })),
    );
    const voice = voices[index];
    if (voice !== undefined && readPreferences().readAloud.provider === engine) {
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

  return (
    <GroupedSection title={m(msg("Voice call"))}>
      <GroupedRow
        title={m(msg("Reply voice"))}
        detail={engineLabel(engine)}
        chevron
        disabled={!loaded}
        onPress={() => void chooseEngine()}
      />
      {engine === "system" ? null : (
        <GroupedRow
          title={m(msg({ context: "speech voice" })`Voice`)}
          detail={voiceName(readAloud.voice)}
          chevron
          disabled={!loaded || voiceCatalog.waiting}
          onPress={() => void chooseVoice()}
        />
      )}
      <GroupedRow
        title={m(msg("Speech speed"))}
        detail={`${readAloud.speed}×`}
        chevron
        disabled={!loaded}
        onPress={() => void chooseSpeed()}
      />
      <ToggleRow
        title={m(msg("Pause microphone during replies"))}
        description={m(msg("Turn this on if the agent hears its own voice."))}
        value={voiceCallPauseMicWhileSpeaking}
        disabled={!loaded}
        onChange={(value) => void save({ voiceCallPauseMicWhileSpeaking: value })}
      />
    </GroupedSection>
  );
}
