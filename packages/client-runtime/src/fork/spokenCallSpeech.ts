import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_READ_ALOUD_SPEED } from "@t3tools/contracts/fork/cloudSpeechSynthesis";
import type { ServerDefaultSpeechSynthesis } from "@t3tools/contracts/fork/defaultSpeechSynthesis";
import type {
  InheritedSpeechSynthesisOverride,
  ReadAloudSettings,
} from "@t3tools/contracts/readAloud";

type InheritedSpeechSynthesisProvider = Exclude<ReadAloudSettings["provider"], "off">;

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

function readInheritedOverride(
  settings: ReadAloudSettings,
  provider: InheritedSpeechSynthesisProvider,
): InheritedSpeechSynthesisOverride | undefined {
  const entry = settings.inheritedOverrides?.[provider];
  if (entry !== undefined) return entry;
  if (settings.inheritedProvider === provider) {
    return {
      ...(provider !== "system" && settings.model.length > 0 ? { model: settings.model } : {}),
      voice: settings.voice,
    };
  }
  if (
    provider === "system" &&
    settings.inheritedProvider === undefined &&
    settings.environmentId === null &&
    settings.voice.length > 0
  ) {
    return { voice: settings.voice };
  }
  return undefined;
}

function collectInheritedOverrides(
  stored: ReadAloudSettings,
): Partial<Record<InheritedSpeechSynthesisProvider, InheritedSpeechSynthesisOverride>> {
  const overrides: Partial<
    Record<InheritedSpeechSynthesisProvider, InheritedSpeechSynthesisOverride>
  > = { ...stored.inheritedOverrides };
  if (stored.inheritedProvider && overrides[stored.inheritedProvider] === undefined) {
    overrides[stored.inheritedProvider] = {
      ...(stored.inheritedProvider !== "system" && stored.model.length > 0
        ? { model: stored.model }
        : {}),
      voice: stored.voice,
    };
  } else if (
    stored.inheritedProvider === undefined &&
    stored.environmentId === null &&
    stored.voice.length > 0 &&
    overrides.system === undefined
  ) {
    overrides.system = { voice: stored.voice };
  }
  return overrides;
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
  const override = readInheritedOverride(settings, config.provider);
  if (config.provider === "system") {
    return {
      ...settings,
      provider: "system",
      environmentId: null,
      model: "",
      voice: override?.voice ?? config.voice ?? "",
    };
  }
  return {
    ...settings,
    provider: config.provider,
    environmentId,
    model: override?.model && override.model.length > 0 ? override.model : (config.model ?? ""),
    voice: override?.voice ?? config.voice ?? "",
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
    const override = readInheritedOverride(settings, serverDefault.provider);
    if (serverDefault.provider === "system") {
      return {
        ...settings,
        provider: "system",
        environmentId: null,
        model: "",
        voice: override?.voice ?? serverDefault.voice ?? "",
        speed,
        localSystemVoiceOnly: true,
      };
    }
    return {
      ...settings,
      provider: serverDefault.provider,
      environmentId: boundEnvironmentId,
      model:
        override?.model && override.model.length > 0 ? override.model : (serverDefault.model ?? ""),
      voice: override?.voice ?? serverDefault.voice ?? "",
      speed,
    };
  }

  const systemOverride = readInheritedOverride(settings, "system");
  return {
    ...settings,
    provider: "system",
    environmentId: null,
    model: "",
    voice: systemOverride?.voice ?? "",
    speed,
    localSystemVoiceOnly: true,
  };
}

function withoutInheritedState(settings: ReadAloudSettings): ReadAloudSettings {
  if (
    !("disabledByUser" in settings) &&
    !("inheritedProvider" in settings) &&
    !("inheritedOverrides" in settings)
  ) {
    return settings;
  }
  const {
    disabledByUser: _disabled,
    inheritedProvider: _inherited,
    inheritedOverrides: _overrides,
    ...rest
  } = settings;
  return rest;
}

/**
 * Merges a user edit onto stored `ReadAloudSettings`, recording explicit "off" opt-outs and
 * scoping voice/model edits made over a server default to that provider without pinning a global
 * provider or environment across other servers.
 */
export function mergeReadAloudSettingsUpdate(
  stored: ReadAloudSettings,
  effective: SpokenCallSpeechSettings,
  patch: Partial<ReadAloudSettings>,
): ReadAloudSettings {
  if (patch.provider === "off") {
    return {
      ...withoutInheritedState({ ...stored, ...patch }),
      provider: "off",
      environmentId: null,
      model: "",
      voice: "",
      disabledByUser: true,
    };
  }
  if (patch.provider !== undefined) {
    return withoutInheritedState({ ...stored, ...patch });
  }
  if (
    stored.provider === "off" &&
    (patch.model !== undefined || patch.voice !== undefined) &&
    effective.provider !== "off"
  ) {
    const provider = effective.provider;
    const overrides = collectInheritedOverrides(stored);
    const previous = overrides[provider];
    const nextModel =
      provider === "system"
        ? undefined
        : patch.model !== undefined
          ? patch.model.length > 0
            ? patch.model
            : undefined
          : previous?.model;
    const nextVoice = patch.voice !== undefined ? patch.voice : previous?.voice;
    if (nextModel === undefined && nextVoice === undefined) {
      delete overrides[provider];
    } else {
      overrides[provider] = {
        ...(nextModel !== undefined ? { model: nextModel } : {}),
        ...(nextVoice !== undefined ? { voice: nextVoice } : {}),
      };
    }
    const {
      inheritedProvider: _inherited,
      inheritedOverrides: _overrides,
      ...rest
    } = { ...stored, ...patch };
    return {
      ...rest,
      provider: "off",
      environmentId: null,
      model: "",
      voice: "",
      ...(Object.keys(overrides).length > 0 ? { inheritedOverrides: overrides } : {}),
    };
  }
  return { ...stored, ...patch };
}
