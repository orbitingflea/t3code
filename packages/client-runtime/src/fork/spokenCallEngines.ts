import {
  OPENAI_REALTIME_TTS_DEFAULT_MODEL,
  OPENAI_REALTIME_TTS_FLAGSHIP_MODEL,
} from "@t3tools/contracts/fork/cloudSpeechSynthesis";
import { READ_ALOUD_LABELS, type ReadAloudSettings } from "@t3tools/contracts/readAloud";

export type SpokenCallSpeechProvider = Exclude<ReadAloudSettings["provider"], "off">;

export interface SpokenCallEngine<P extends SpokenCallSpeechProvider = SpokenCallSpeechProvider> {
  readonly id: string;
  readonly provider: P;
  /** Empty when the provider picks its own default. */
  readonly model: string;
  readonly label: string;
}

/** Lists the voice call engine choices; each OpenAI Realtime model is a choice of its own. */
export const spokenCallEngines = <P extends SpokenCallSpeechProvider>(
  providers: ReadonlyArray<P>,
): ReadonlyArray<SpokenCallEngine<P>> =>
  providers.flatMap((provider) =>
    provider === "openai-realtime"
      ? [
          {
            id: OPENAI_REALTIME_TTS_DEFAULT_MODEL,
            provider,
            model: OPENAI_REALTIME_TTS_DEFAULT_MODEL,
            label: "OpenAI Realtime Mini",
          },
          {
            id: OPENAI_REALTIME_TTS_FLAGSHIP_MODEL,
            provider,
            model: OPENAI_REALTIME_TTS_FLAGSHIP_MODEL,
            label: "OpenAI Realtime",
          },
        ]
      : [{ id: provider, provider, model: "", label: READ_ALOUD_LABELS[provider] }],
  );

/** The choice that `settings` resolve to; an unset model is the provider's default, listed first. */
export function activeSpokenCallEngine(
  settings: Pick<ReadAloudSettings, "provider" | "model">,
): SpokenCallEngine {
  const provider = settings.provider === "off" ? "system" : settings.provider;
  const engines = spokenCallEngines([provider]);
  return engines.find((engine) => engine.model === settings.model) ?? engines[0]!;
}
