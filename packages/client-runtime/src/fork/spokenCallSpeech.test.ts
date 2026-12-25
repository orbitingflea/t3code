import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts/readAloud";
import { describe, expect, it } from "vite-plus/test";

import {
  filterLocalSystemVoices,
  resolveSpokenCallSpeechSettings,
  selectLocalSystemVoice,
  type SystemSpeechVoice,
} from "./spokenCallSpeech.ts";

const REMOTE_DEFAULT: SystemSpeechVoice = {
  voiceURI: "google-remote-en",
  name: "Google US English",
  lang: "en-US",
  localService: false,
  default: true,
};

const LOCAL_EN: SystemSpeechVoice = {
  voiceURI: "local-samantha",
  name: "Samantha",
  lang: "en-US",
  localService: true,
  default: false,
};

const LOCAL_FR: SystemSpeechVoice = {
  voiceURI: "local-amelie",
  name: "Amelie",
  lang: "fr-CA",
  localService: true,
  default: true,
};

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
    expect(offResolved.localSystemVoiceOnly).toBe(true);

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
    expect(explicitResolved.localSystemVoiceOnly).toBeUndefined();
  });

  it("selects only localService browser voices when Read Aloud is Off", () => {
    const envId = EnvironmentId.make("env-1");
    const voices = [REMOTE_DEFAULT, LOCAL_EN, LOCAL_FR];

    expect(filterLocalSystemVoices(voices).map((v) => v.voiceURI)).toEqual([
      "local-samantha",
      "local-amelie",
    ]);

    const resolvedFromDefault = resolveSpokenCallSpeechSettings({
      settings: DEFAULT_READ_ALOUD_SETTINGS,
      boundEnvironmentId: envId,
      availableSystemVoices: voices,
      fallbackLanguage: "en-US",
    });
    expect(resolvedFromDefault.voice).toBe("local-samantha");
    expect(resolvedFromDefault.localSystemVoiceOnly).toBe(true);

    const resolvedIgnoringRemoteVoice = resolveSpokenCallSpeechSettings({
      settings: {
        ...DEFAULT_READ_ALOUD_SETTINGS,
        provider: "off",
        environmentId: null,
        voice: REMOTE_DEFAULT.voiceURI,
        language: "fr",
      },
      boundEnvironmentId: envId,
      availableSystemVoices: voices,
      fallbackLanguage: "en-US",
    });
    expect(resolvedIgnoringRemoteVoice.voice).toBe("local-amelie");

    const resolvedKeepingLocalVoice = resolveSpokenCallSpeechSettings({
      settings: {
        ...DEFAULT_READ_ALOUD_SETTINGS,
        provider: "off",
        environmentId: null,
        voice: LOCAL_FR.voiceURI,
      },
      boundEnvironmentId: envId,
      availableSystemVoices: voices,
      fallbackLanguage: "en-US",
    });
    expect(resolvedKeepingLocalVoice.voice).toBe("local-amelie");

    const resolvedWithoutLocalVoices = resolveSpokenCallSpeechSettings({
      settings: DEFAULT_READ_ALOUD_SETTINGS,
      boundEnvironmentId: envId,
      availableSystemVoices: [REMOTE_DEFAULT],
      fallbackLanguage: "en-US",
    });
    expect(resolvedWithoutLocalVoices.voice).toBe("");
    expect(resolvedWithoutLocalVoices.localSystemVoiceOnly).toBe(true);

    expect(
      selectLocalSystemVoice({
        voices: [REMOTE_DEFAULT, LOCAL_EN, LOCAL_FR],
        language: "de-DE",
      })?.voiceURI,
    ).toBe("local-amelie");
  });

  it("leaves explicit system provider voice choice untouched", () => {
    const envId = EnvironmentId.make("env-1");
    const explicitSystem = resolveSpokenCallSpeechSettings({
      settings: {
        ...DEFAULT_READ_ALOUD_SETTINGS,
        provider: "system",
        voice: REMOTE_DEFAULT.voiceURI,
      },
      boundEnvironmentId: envId,
      availableSystemVoices: [REMOTE_DEFAULT, LOCAL_EN],
      fallbackLanguage: "en-US",
    });
    expect(explicitSystem.provider).toBe("system");
    expect(explicitSystem.voice).toBe(REMOTE_DEFAULT.voiceURI);
    expect(explicitSystem.localSystemVoiceOnly).toBeUndefined();
  });
});
