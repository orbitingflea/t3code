import { CLOUD_SPEECH_PROVIDER_NAMES, type CloudSpeechProvider } from "../speech.ts";

export const FORK_CLOUD_SPEECH_SYNTHESIS_PROVIDERS = ["openai-realtime", "google-chirp"] as const;
export type ForkCloudSpeechSynthesisProvider =
  (typeof FORK_CLOUD_SPEECH_SYNTHESIS_PROVIDERS)[number];
const FORK_PROVIDER_SET: ReadonlySet<string> = new Set(FORK_CLOUD_SPEECH_SYNTHESIS_PROVIDERS);

export function isForkCloudSpeechSynthesisProvider(
  provider: string,
): provider is ForkCloudSpeechSynthesisProvider {
  return FORK_PROVIDER_SET.has(provider);
}

export const DEFAULT_READ_ALOUD_SPEED = 1.35;

export const OPENAI_REALTIME_TTS_DEFAULT_MODEL = "gpt-realtime-2.1-mini";
export const OPENAI_REALTIME_TTS_FLAGSHIP_MODEL = "gpt-realtime-2.1";
export const OPENAI_REALTIME_TTS_MODELS = [
  {
    id: OPENAI_REALTIME_TTS_DEFAULT_MODEL,
    name: "GPT Realtime 2.1 Mini",
    description: "Fast, lower-cost OpenAI Realtime speech synthesis.",
    recommended: true,
  },
  {
    id: OPENAI_REALTIME_TTS_FLAGSHIP_MODEL,
    name: "GPT Realtime 2.1",
    description: "Flagship OpenAI Realtime speech synthesis for natural bilingual phrasing.",
    recommended: false,
  },
] as const;

export const OPENAI_REALTIME_TTS_DEFAULT_VOICE = "marin";
export const OPENAI_REALTIME_TTS_VOICES = [
  "marin",
  "cedar",
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "sage",
  "shimmer",
  "verse",
] as const;
export const OPENAI_REALTIME_TTS_VOICE_NAMES: Readonly<Record<string, string>> = {
  marin: "Marin",
  cedar: "Cedar",
  alloy: "Alloy",
  ash: "Ash",
  ballad: "Ballad",
  coral: "Coral",
  echo: "Echo",
  sage: "Sage",
  shimmer: "Shimmer",
  verse: "Verse",
};

export const GOOGLE_CHIRP_TTS_MODEL_ID = "chirp3-hd";
export const GOOGLE_CHIRP_TTS_DEFAULT_VOICE = "Algenib";

export const FORK_READ_ALOUD_LABELS = {
  "openai-realtime": "OpenAI Realtime",
  "google-chirp": "Google Chirp 3 HD",
} as const satisfies Record<ForkCloudSpeechSynthesisProvider, string>;

const FORK_CLOUD_SPEECH_SYNTHESIS_COMPANY_NAMES = {
  "openai-realtime": "OpenAI",
  "google-chirp": "Google Cloud",
} as const satisfies Record<ForkCloudSpeechSynthesisProvider, string>;

type AnyCloudSpeechSynthesisProvider =
  | "xai"
  | "openrouter"
  | "elevenlabs"
  | ForkCloudSpeechSynthesisProvider;

export function cloudSpeechSynthesisApiKeyProvider(
  provider: AnyCloudSpeechSynthesisProvider,
): CloudSpeechProvider | null {
  switch (provider) {
    case "openai-realtime":
      return "openai";
    case "google-chirp":
      return null;
    case "xai":
    case "openrouter":
    case "elevenlabs":
      return provider;
  }
}

export function cloudSpeechSynthesisCompanyName(provider: AnyCloudSpeechSynthesisProvider): string {
  switch (provider) {
    case "openai-realtime":
    case "google-chirp":
      return FORK_CLOUD_SPEECH_SYNTHESIS_COMPANY_NAMES[provider];
    case "xai":
    case "openrouter":
    case "elevenlabs":
      return CLOUD_SPEECH_PROVIDER_NAMES[provider];
  }
}

export function cloudSpeechSynthesisSupportsHostAuth(
  provider: AnyCloudSpeechSynthesisProvider,
): boolean {
  return provider === "openai-realtime" || provider === "google-chirp";
}

export function cloudSpeechSynthesisHostAuthDescription(
  company: string,
  environmentLabel: string,
): string {
  return `Replies you play are sent to ${company} through ${environmentLabel} using its configured cloud credentials.`;
}

export function cloudSpeechSynthesisHostAuthSummary(
  company: string,
  environmentLabel: string,
  supportsSettingsKey: boolean,
): string {
  if (supportsSettingsKey) {
    return `Uses ${company} host credentials configured on ${environmentLabel}, or an API key saved in Settings. This choice applies only to this device.`;
  }
  return `Uses the ${company} credentials configured on ${environmentLabel}. This choice applies only to this device.`;
}

export function cloudSpeechSynthesisRemoveKeyHostAuthDescription(
  company: string,
  environmentLabel: string,
): string {
  return `Removing this Settings key revokes dictation access on ${environmentLabel}; read aloud will continue using host-configured ${company} credentials until removed on the host.`;
}

export function missingSpeechSynthesisKeyMessage(provider: string, label: string): string {
  switch (provider) {
    case "openai-realtime":
      return "OpenAI API key is missing on this environment. Configure OPENAI_API_KEY on the server or add an OpenAI API key in Settings → Voice.";
    case "google-chirp":
      return "Google Cloud credentials are missing on this environment. Configure Google Cloud credentials or GOOGLE_CLOUD_TTS_API_KEY on the server.";
    default:
      return `${label} API key is missing on this environment. Add your ${label} API key in Settings → Voice.`;
  }
}

export function policyBlockedSpeechSynthesisMessage(provider: string, label: string): string {
  switch (provider) {
    case "openai-realtime":
      return "OpenAI speech credentials are blocked by this environment's managed policy.";
    case "google-chirp":
      return "Google Cloud speech credentials are blocked by this environment's managed policy.";
    default:
      return `${label} credentials are blocked by this environment's managed policy.`;
  }
}
