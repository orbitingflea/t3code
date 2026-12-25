import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_READ_ALOUD_SPEED } from "@t3tools/contracts/fork/cloudSpeechSynthesis";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";

export interface SystemSpeechVoice {
  readonly voiceURI: string;
  readonly name: string;
  readonly lang: string;
  readonly localService: boolean;
  readonly default: boolean;
}

export interface SpokenCallSpeechSettings extends ReadAloudSettings {
  readonly localSystemVoiceOnly?: boolean | undefined;
}

function normalizeLangTag(lang: string | undefined): string {
  return (lang ?? "").trim().toLowerCase().replaceAll("_", "-");
}

function primaryLangSubtag(normalizedTag: string): string {
  const dashIndex = normalizedTag.indexOf("-");
  return dashIndex === -1 ? normalizedTag : normalizedTag.slice(0, dashIndex);
}

function pickPreferredVoice<T extends SystemSpeechVoice>(voices: ReadonlyArray<T>): T | null {
  return voices.find((voice) => voice.default) ?? voices[0] ?? null;
}

export function filterLocalSystemVoices<T extends SystemSpeechVoice>(
  voices: ReadonlyArray<T>,
): ReadonlyArray<T> {
  return voices.filter((voice) => voice.localService && voice.voiceURI.length > 0);
}

export function selectLocalSystemVoice<T extends SystemSpeechVoice>(input: {
  readonly voices: ReadonlyArray<T>;
  readonly preferredVoiceURI?: string | undefined;
  readonly language?: string | undefined;
  readonly fallbackLanguage?: string | undefined;
}): T | null {
  const localVoices = filterLocalSystemVoices(input.voices);
  if (localVoices.length === 0) return null;

  if (input.preferredVoiceURI) {
    const preferred = localVoices.find((voice) => voice.voiceURI === input.preferredVoiceURI);
    if (preferred) return preferred;
  }

  const targetTag = normalizeLangTag(
    input.language && input.language !== "auto" ? input.language : input.fallbackLanguage,
  );
  if (targetTag) {
    const exactMatch = pickPreferredVoice(
      localVoices.filter((voice) => normalizeLangTag(voice.lang) === targetTag),
    );
    if (exactMatch) return exactMatch;

    const targetPrimary = primaryLangSubtag(targetTag);
    const primaryMatch = pickPreferredVoice(
      localVoices.filter(
        (voice) => primaryLangSubtag(normalizeLangTag(voice.lang)) === targetPrimary,
      ),
    );
    if (primaryMatch) return primaryMatch;
  }

  return pickPreferredVoice(localVoices);
}

/**
 * Resolves speech settings for a spoken call without silently enabling paid cloud providers.
 * When Read Aloud is Off, falls back only to local on-device system voices.
 */
export function resolveSpokenCallSpeechSettings(input: {
  readonly settings: ReadAloudSettings;
  readonly boundEnvironmentId: EnvironmentId;
  readonly availableSystemVoices?: ReadonlyArray<SystemSpeechVoice> | undefined;
  readonly fallbackLanguage?: string | undefined;
}): SpokenCallSpeechSettings {
  const { settings, boundEnvironmentId } = input;
  const speed =
    Number.isFinite(settings.speed) && settings.speed >= 0.7 && settings.speed <= 1.5
      ? settings.speed
      : DEFAULT_READ_ALOUD_SPEED;

  if (settings.provider !== "off") {
    return {
      ...settings,
      speed,
      environmentId:
        settings.provider === "system" ? null : (settings.environmentId ?? boundEnvironmentId),
    };
  }

  const preferredVoice = settings.environmentId === null ? settings.voice : "";
  const voice =
    input.availableSystemVoices !== undefined
      ? (selectLocalSystemVoice({
          voices: input.availableSystemVoices,
          preferredVoiceURI: preferredVoice,
          language: settings.language,
          fallbackLanguage: input.fallbackLanguage,
        })?.voiceURI ?? "")
      : preferredVoice;

  return {
    ...settings,
    provider: "system",
    environmentId: null,
    model: "",
    voice,
    speed,
    localSystemVoiceOnly: true,
  };
}
