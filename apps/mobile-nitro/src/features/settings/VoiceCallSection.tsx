import { useAtomValue } from "@effect/atom-react";
import { getSpeechSynthesisModels } from "@t3tools/client-runtime/voice-input";
import {
  CloudSpeechSynthesisProvider,
  READ_ALOUD_LABELS,
  READ_ALOUD_SPEEDS,
  type ReadAloudSettings,
  type SpeechSynthesisCatalog,
} from "@t3tools/contracts/readAloud";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import type { Preferences } from "../../state/preferences.logic.ts";
import {
  preferencesAtom,
  preferencesLoadedAtom,
  readPreferences,
  savePreferences,
} from "../../state/preferences.ts";
import { readLiveVoiceConnection, runSpeech } from "../../state/voice.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { chooseOption, confirmAlert, showAlert } from "../../ui/uikit.ts";
import { liveVoiceSession } from "../voice/liveVoiceSession.ts";
import { ToggleRow } from "./controls.tsx";

type Engine = Exclude<ReadAloudSettings["provider"], "off">;

const FIRST_ENGINES = ["system", "openai-realtime", "google-chirp", "local"] as const;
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
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const [loadingVoices, setLoadingVoices] = useState(false);
  const engine: Engine = readAloud.provider === "off" ? "system" : readAloud.provider;
  const engineLabel = (value: Engine) =>
    value === "system"
      ? m(msg("This device"))
      : value === "local"
        ? m(msg("Local model"))
        : READ_ALOUD_LABELS[value];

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
          msg`The environment you call sends the text of its spoken replies to ${{ provider }}, using its own API key.`,
        ),
        confirmTitle: m(msg`Use ${{ provider }}`),
      });
      if (!confirmed) return;
    }
    // Without an environment of its own, the setting follows the one each call is on.
    await saveSpeech({ provider: next, environmentId: null, model: "", voice: "" });
  };

  const chooseVoice = async () => {
    if (engine === "system" || loadingVoices) return;
    const connection = [...presentations.keys()]
      .map(readLiveVoiceConnection)
      .find((candidate) => candidate !== null);
    if (!connection) {
      void showAlert(m(msg("Environment not connected")), "");
      return;
    }
    setLoadingVoices(true);
    let catalog: SpeechSynthesisCatalog | null;
    try {
      catalog = await runSpeech(getSpeechSynthesisModels(connection, engine));
    } catch {
      catalog = null;
    } finally {
      setLoadingVoices(false);
    }
    const model = catalog?.models.find(
      (candidate) => candidate.id === (readAloud.model || catalog?.defaultModel),
    );
    if (model === undefined || model.voices.length === 0) {
      void showAlert(m(msg("Could not load voices")), catalog?.error ?? "");
      return;
    }
    const voices = ["", ...model.voices];
    const index = await chooseOption(
      m(msg({ context: "speech voice" })`Voice`),
      voices.map((voice) => ({
        title: voice === "" ? m(msg("Default")) : (model.voiceNames?.[voice] ?? voice),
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
          detail={readAloud.voice || m(msg("Default"))}
          chevron
          disabled={!loaded || loadingVoices}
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
