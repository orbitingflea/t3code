import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_READ_ALOUD_SPEED } from "@t3tools/contracts/fork/cloudSpeechSynthesis";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";

/**
 * Resolves speech settings for a spoken call without silently enabling paid cloud providers.
 * When Read Aloud is Off, falls back only to local on-device system voices.
 */
export function resolveSpokenCallSpeechSettings(input: {
  readonly settings: ReadAloudSettings;
  readonly boundEnvironmentId: EnvironmentId;
}): ReadAloudSettings {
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

  return {
    ...settings,
    provider: "system",
    environmentId: null,
    model: "",
    voice: settings.environmentId === null ? settings.voice : "",
    speed,
  };
}
