import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_READ_ALOUD_SPEED } from "@t3tools/contracts/fork/cloudSpeechSynthesis";
import type { ServerDefaultSpeechSynthesis } from "@t3tools/contracts/fork/defaultSpeechSynthesis";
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

export interface ServerDefaultSpeechSynthesisSource {
  readonly environmentId: EnvironmentId;
  readonly config: ServerDefaultSpeechSynthesis;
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
 * Picks the server-configured speech default. When `boundEnvironmentId` is provided, only that
 * environment is consulted so replies are never routed to an unrelated server. Otherwise picks
 * the first connected environment that configures a default.
 */
export function selectServerDefaultSpeechSynthesis(input: {
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly defaultSpeechSynthesis: ServerDefaultSpeechSynthesis | null | undefined;
    readonly connected?: boolean | undefined;
  }>;
  readonly boundEnvironmentId?: EnvironmentId | null | undefined;
}): ServerDefaultSpeechSynthesisSource | null {
  if (input.boundEnvironmentId != null) {
    const bound = input.environments.find(
      (entry) => entry.environmentId === input.boundEnvironmentId,
    );
    return bound?.defaultSpeechSynthesis != null
      ? { environmentId: bound.environmentId, config: bound.defaultSpeechSynthesis }
      : null;
  }
  const first = input.environments.find(
    (entry) => entry.connected !== false && entry.defaultSpeechSynthesis != null,
  );
  return first?.defaultSpeechSynthesis != null
    ? { environmentId: first.environmentId, config: first.defaultSpeechSynthesis }
    : null;
}

/**
 * Resolves Read Aloud settings by inheriting the server's `defaultSpeechSynthesis` while the
 * client has neither chosen a provider nor explicitly turned Read Aloud off.
 */
export function resolveReadAloudSettings(input: {
  readonly settings: ReadAloudSettings;
  readonly serverDefault?: ServerDefaultSpeechSynthesisSource | null | undefined;
}): ReadAloudSettings {
  const { settings, serverDefault } = input;
  if (settings.provider !== "off" || settings.disabledByUser === true || !serverDefault) {
    return settings;
  }
  const { config, environmentId } = serverDefault;
  if (config.provider === "system") {
    return {
      ...settings,
      provider: "system",
      environmentId: null,
      model: "",
      voice: config.voice ?? "",
    };
  }
  return {
    ...settings,
    provider: config.provider,
    environmentId,
    model: config.model ?? "",
    voice: config.voice ?? "",
  };
}

/**
 * Resolves speech settings for a spoken call without hardcoding a paid vendor.
 * When Read Aloud is Off, honors the bound environment's `defaultSpeechSynthesis` if configured,
 * and falls back to local on-device system voices only when no server default is configured.
 */
export function resolveSpokenCallSpeechSettings(input: {
  readonly settings: ReadAloudSettings;
  readonly boundEnvironmentId: EnvironmentId;
  readonly serverDefault?: ServerDefaultSpeechSynthesis | null | undefined;
}): SpokenCallSpeechSettings {
  const { settings, boundEnvironmentId, serverDefault } = input;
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

  if (serverDefault != null) {
    if (serverDefault.provider === "system") {
      return {
        ...settings,
        provider: "system",
        environmentId: null,
        model: "",
        voice:
          settings.environmentId === null && settings.voice.length > 0
            ? settings.voice
            : (serverDefault.voice ?? ""),
        speed,
      };
    }
    return {
      ...settings,
      provider: serverDefault.provider,
      environmentId: boundEnvironmentId,
      model: serverDefault.model ?? "",
      voice: settings.voice.length > 0 ? settings.voice : (serverDefault.voice ?? ""),
      speed,
    };
  }

  return {
    ...settings,
    provider: "system",
    environmentId: null,
    model: "",
    voice: settings.environmentId === null ? settings.voice : "",
    speed,
    localSystemVoiceOnly: true,
  };
}

function withoutDisabledByUser(settings: ReadAloudSettings): ReadAloudSettings {
  if (!("disabledByUser" in settings)) return settings;
  const { disabledByUser: _disabled, ...rest } = settings;
  return rest;
}

/**
 * Merges a user edit onto stored `ReadAloudSettings`, recording explicit "off" opt-outs and
 * materializing inherited server-default providers when the user customizes model or voice.
 */
export function mergeReadAloudSettingsUpdate(
  stored: ReadAloudSettings,
  effective: SpokenCallSpeechSettings,
  patch: Partial<ReadAloudSettings>,
  options?: { readonly keepEnvironmentUnbound?: boolean },
): ReadAloudSettings {
  if (patch.provider === "off") {
    return {
      ...withoutDisabledByUser({ ...stored, ...patch }),
      provider: "off",
      environmentId: null,
      model: "",
      voice: "",
      disabledByUser: true,
    };
  }
  if (patch.provider !== undefined) {
    return withoutDisabledByUser({ ...stored, ...patch });
  }
  if (
    stored.provider === "off" &&
    stored.disabledByUser !== true &&
    (patch.model !== undefined || patch.voice !== undefined) &&
    effective.provider !== "off" &&
    !effective.localSystemVoiceOnly
  ) {
    return withoutDisabledByUser({
      ...stored,
      provider: effective.provider,
      environmentId:
        options?.keepEnvironmentUnbound || effective.provider === "system"
          ? null
          : effective.environmentId,
      model: effective.model,
      voice: effective.voice,
      ...patch,
    });
  }
  return { ...stored, ...patch };
}
