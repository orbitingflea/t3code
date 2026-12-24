import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts/readAloud";
import { describe, expect, it } from "vite-plus/test";

import { resolveSpokenCallSpeechSettings } from "./spokenCallSpeech.ts";

describe("spokenCallSpeech", () => {
  it("defaults to on-device system voice when Read Aloud is Off and preserves explicit cloud providers", () => {
    const envId = EnvironmentId.make("env-1");

    const offResolved = resolveSpokenCallSpeechSettings({
      settings: DEFAULT_READ_ALOUD_SETTINGS,
      boundEnvironmentId: envId,
    });
    expect(offResolved.provider).toBe("system");
    expect(offResolved.speed).toBe(1.35);
    expect(offResolved.environmentId).toBeNull();

    const explicitResolved = resolveSpokenCallSpeechSettings({
      settings: {
        ...DEFAULT_READ_ALOUD_SETTINGS,
        provider: "openai-realtime",
        model: "gpt-realtime-2.1-mini",
        voice: "marin",
        speed: 1.5,
      },
      boundEnvironmentId: envId,
    });
    expect(explicitResolved.provider).toBe("openai-realtime");
    expect(explicitResolved.environmentId).toBe(envId);
    expect(explicitResolved.speed).toBe(1.5);
  });
});
