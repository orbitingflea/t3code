import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts/readAloud";
import { describe, expect, it } from "vite-plus/test";

import {
  filterLocalSystemVoices,
  mergeReadAloudSettingsUpdate,
  resolveReadAloudSettings,
  resolveSpokenCallSpeechSettings,
  selectLocalSystemVoice,
  selectServerDefaultSpeechSynthesis,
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

  it("selects only localService browser voices", () => {
    const voices = [REMOTE_DEFAULT, LOCAL_EN, LOCAL_FR];

    expect(filterLocalSystemVoices(voices).map((v) => v.voiceURI)).toEqual([
      "local-samantha",
      "local-amelie",
    ]);

    expect(
      selectLocalSystemVoice({
        voices,
        fallbackLanguage: "en-US",
      })?.voiceURI,
    ).toBe("local-samantha");

    expect(
      selectLocalSystemVoice({
        voices,
        preferredVoiceURI: REMOTE_DEFAULT.voiceURI,
        language: "fr",
        fallbackLanguage: "en-US",
      })?.voiceURI,
    ).toBe("local-amelie");

    expect(
      selectLocalSystemVoice({
        voices,
        preferredVoiceURI: LOCAL_FR.voiceURI,
        fallbackLanguage: "en-US",
      })?.voiceURI,
    ).toBe("local-amelie");

    expect(
      selectLocalSystemVoice({
        voices: [REMOTE_DEFAULT],
        fallbackLanguage: "en-US",
      }),
    ).toBeNull();

    expect(
      selectLocalSystemVoice({
        voices,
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
    });
    expect(explicitSystem.provider).toBe("system");
    expect(explicitSystem.voice).toBe(REMOTE_DEFAULT.voiceURI);
    expect(explicitSystem.localSystemVoiceOnly).toBeUndefined();
  });

  it("uses server defaultSpeechSynthesis when Read Aloud is Off and honors explicit local overrides", () => {
    const envId = EnvironmentId.make("env-1");
    const serverDefault = {
      provider: "openai-realtime" as const,
      model: "gpt-realtime-2.1-mini",
    };

    const inherited = resolveSpokenCallSpeechSettings({
      settings: DEFAULT_READ_ALOUD_SETTINGS,
      boundEnvironmentId: envId,
      serverDefault,
    });
    expect(inherited.provider).toBe("openai-realtime");
    expect(inherited.environmentId).toBe(envId);
    expect(inherited.model).toBe("gpt-realtime-2.1-mini");
    expect(inherited.voice).toBe("");
    expect(inherited.speed).toBe(1.35);
    expect(inherited.localSystemVoiceOnly).toBeUndefined();

    // Explicit local system choice overrides the server default.
    const explicitSystem = resolveSpokenCallSpeechSettings({
      settings: { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "system", speed: 1.5 },
      boundEnvironmentId: envId,
      serverDefault,
    });
    expect(explicitSystem.provider).toBe("system");
    expect(explicitSystem.environmentId).toBeNull();
    expect(explicitSystem.speed).toBe(1.5);

    // Turning regular Read Aloud off still lets spoken calls use the server default.
    const disabledReadAloud = resolveSpokenCallSpeechSettings({
      settings: { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "off", disabledByUser: true },
      boundEnvironmentId: envId,
      serverDefault,
    });
    expect(disabledReadAloud.provider).toBe("openai-realtime");
    expect(disabledReadAloud.model).toBe("gpt-realtime-2.1-mini");
  });

  it("selects and resolves server default for regular Read Aloud while respecting isolation, connectivity, and explicit opt-out", () => {
    const env1 = EnvironmentId.make("env-1");
    const env2 = EnvironmentId.make("env-2");
    const env3 = EnvironmentId.make("env-3");
    const env2Default = {
      provider: "openai-realtime" as const,
      model: "gpt-realtime-2.1-mini",
    };

    // A bound environment with no default never falls back to another environment.
    expect(
      selectServerDefaultSpeechSynthesis({
        environments: [
          { environmentId: env1, defaultSpeechSynthesis: null, connected: true },
          { environmentId: env2, defaultSpeechSynthesis: env2Default, connected: true },
        ],
        boundEnvironmentId: env1,
      }),
    ).toBeNull();

    // Without a bound environment, disconnected servers are skipped.
    const picked = selectServerDefaultSpeechSynthesis({
      environments: [
        {
          environmentId: env3,
          defaultSpeechSynthesis: { provider: "google-chirp" },
          connected: false,
        },
        { environmentId: env1, defaultSpeechSynthesis: null, connected: true },
        { environmentId: env2, defaultSpeechSynthesis: env2Default, connected: true },
      ],
    });
    expect(picked).toEqual({
      environmentId: env2,
      config: env2Default,
    });

    const resolved = resolveReadAloudSettings({
      settings: DEFAULT_READ_ALOUD_SETTINGS,
      serverDefault: picked,
    });
    expect(resolved).toMatchObject({
      provider: "openai-realtime",
      environmentId: env2,
      model: "gpt-realtime-2.1-mini",
      voice: "",
    });

    // Explicit Off opt-out is respected for Read Aloud, and changing voice during a call does not re-enable Read Aloud.
    const optedOut = mergeReadAloudSettingsUpdate(DEFAULT_READ_ALOUD_SETTINGS, resolved, {
      provider: "off",
    });
    expect(optedOut.disabledByUser).toBe(true);
    expect(resolveReadAloudSettings({ settings: optedOut, serverDefault: picked }).provider).toBe(
      "off",
    );
    const optedOutCall = resolveSpokenCallSpeechSettings({
      settings: optedOut,
      boundEnvironmentId: env2,
      serverDefault: env2Default,
    });
    const optedOutVoiceEdit = mergeReadAloudSettingsUpdate(optedOut, optedOutCall, {
      voice: "coral",
    });
    expect(optedOutVoiceEdit.provider).toBe("off");
    expect(optedOutVoiceEdit.disabledByUser).toBe(true);
    expect(optedOutVoiceEdit.voice).toBe("");
    expect(optedOutVoiceEdit.inheritedOverrides).toEqual({
      "openai-realtime": { voice: "coral" },
    });
    expect(
      resolveReadAloudSettings({ settings: optedOutVoiceEdit, serverDefault: picked }).provider,
    ).toBe("off");
    expect(
      resolveSpokenCallSpeechSettings({
        settings: optedOutVoiceEdit,
        boundEnvironmentId: env2,
        serverDefault: env2Default,
      }).voice,
    ).toBe("coral");

    // Server-configured system voice keeps local-only restriction and allows selecting another voice or Default without pinning provider.
    const systemDefault = { provider: "system" as const, voice: LOCAL_EN.voiceURI };
    const systemCall = resolveSpokenCallSpeechSettings({
      settings: DEFAULT_READ_ALOUD_SETTINGS,
      boundEnvironmentId: env1,
      serverDefault: systemDefault,
    });
    expect(systemCall.voice).toBe(LOCAL_EN.voiceURI);
    expect(systemCall.localSystemVoiceOnly).toBe(true);
    expect(
      resolveSpokenCallSpeechSettings({
        settings: DEFAULT_READ_ALOUD_SETTINGS,
        boundEnvironmentId: env1,
        serverDefault: { provider: "system" },
      }).localSystemVoiceOnly,
    ).toBe(true);
    const systemOverride = mergeReadAloudSettingsUpdate(DEFAULT_READ_ALOUD_SETTINGS, systemCall, {
      voice: LOCAL_FR.voiceURI,
    });
    expect(systemOverride).toMatchObject({
      provider: "off",
      environmentId: null,
      voice: "",
      inheritedOverrides: { system: { voice: LOCAL_FR.voiceURI } },
    });
    expect(
      resolveSpokenCallSpeechSettings({
        settings: systemOverride,
        boundEnvironmentId: env1,
        serverDefault: systemDefault,
      }),
    ).toMatchObject({
      voice: LOCAL_FR.voiceURI,
      localSystemVoiceOnly: true,
    });
    const systemResetDefault = mergeReadAloudSettingsUpdate(
      DEFAULT_READ_ALOUD_SETTINGS,
      systemCall,
      { voice: "" },
    );
    expect(systemResetDefault).toMatchObject({
      provider: "off",
      environmentId: null,
      voice: "",
      inheritedOverrides: { system: { voice: "" } },
    });
    expect(
      resolveSpokenCallSpeechSettings({
        settings: systemResetDefault,
        boundEnvironmentId: env1,
        serverDefault: systemDefault,
      }).voice,
    ).toBe("");

    // Changing voice while inheriting env2's cloud default never pins env2 or leaks env1's replies.
    const customVoice = mergeReadAloudSettingsUpdate(DEFAULT_READ_ALOUD_SETTINGS, resolved, {
      voice: "coral",
    });
    expect(customVoice).toMatchObject({
      provider: "off",
      environmentId: null,
      model: "",
      voice: "",
      inheritedOverrides: { "openai-realtime": { voice: "coral" } },
    });
    expect("disabledByUser" in customVoice).toBe(false);
    // Env2 keeps the chosen Coral voice for OpenAI Realtime.
    expect(
      resolveSpokenCallSpeechSettings({
        settings: customVoice,
        boundEnvironmentId: env2,
        serverDefault: env2Default,
      }),
    ).toMatchObject({
      provider: "openai-realtime",
      environmentId: env2,
      model: "gpt-realtime-2.1-mini",
      voice: "coral",
    });
    // Env1 (no default or on-device default) stays strictly on-device and ignores Coral.
    expect(
      resolveSpokenCallSpeechSettings({
        settings: customVoice,
        boundEnvironmentId: env1,
        serverDefault: null,
      }),
    ).toMatchObject({
      provider: "system",
      environmentId: null,
      voice: "",
      localSystemVoiceOnly: true,
    });
    expect(
      resolveSpokenCallSpeechSettings({
        settings: customVoice,
        boundEnvironmentId: env1,
        serverDefault: { provider: "system" },
      }),
    ).toMatchObject({
      provider: "system",
      environmentId: null,
      voice: "",
      localSystemVoiceOnly: true,
    });
    // Another cloud provider on env3 does not inherit openai-realtime's model or voice.
    expect(
      resolveSpokenCallSpeechSettings({
        settings: customVoice,
        boundEnvironmentId: env3,
        serverDefault: { provider: "google-chirp" },
      }),
    ).toMatchObject({
      provider: "google-chirp",
      environmentId: env3,
      model: "",
      voice: "",
    });

    // Changing speed keeps inheriting the server default without pinning provider.
    const customSpeed = mergeReadAloudSettingsUpdate(DEFAULT_READ_ALOUD_SETTINGS, resolved, {
      speed: 1.5,
    });
    expect(customSpeed.provider).toBe("off");
    expect(customSpeed.speed).toBe(1.5);
  });

  it("preserves inherited voice and model overrides independently per provider", () => {
    const envOpenAi = EnvironmentId.make("env-openai");
    const envChirp = EnvironmentId.make("env-chirp");
    const envLocal = EnvironmentId.make("env-local");
    const openAiDefault = {
      provider: "openai-realtime" as const,
      model: "gpt-realtime-2.1-mini",
      voice: "marin",
    };
    const chirpDefault = {
      provider: "google-chirp" as const,
      voice: "Algenib",
    };

    // Customize voice and model on envOpenAi.
    const openAiInitial = resolveSpokenCallSpeechSettings({
      settings: DEFAULT_READ_ALOUD_SETTINGS,
      boundEnvironmentId: envOpenAi,
      serverDefault: openAiDefault,
    });
    const afterOpenAiVoice = mergeReadAloudSettingsUpdate(
      DEFAULT_READ_ALOUD_SETTINGS,
      openAiInitial,
      { voice: "coral" },
    );
    const afterOpenAiModel = mergeReadAloudSettingsUpdate(
      afterOpenAiVoice,
      resolveSpokenCallSpeechSettings({
        settings: afterOpenAiVoice,
        boundEnvironmentId: envOpenAi,
        serverDefault: openAiDefault,
      }),
      { model: "gpt-realtime-2.1" },
    );

    // Customize voice on envChirp and on envLocal (system).
    const chirpInitial = resolveSpokenCallSpeechSettings({
      settings: afterOpenAiModel,
      boundEnvironmentId: envChirp,
      serverDefault: chirpDefault,
    });
    const afterChirpVoice = mergeReadAloudSettingsUpdate(afterOpenAiModel, chirpInitial, {
      voice: "Aoede",
    });
    const localInitial = resolveSpokenCallSpeechSettings({
      settings: afterChirpVoice,
      boundEnvironmentId: envLocal,
      serverDefault: null,
    });
    const afterLocalVoice = mergeReadAloudSettingsUpdate(afterChirpVoice, localInitial, {
      voice: LOCAL_EN.voiceURI,
    });

    // Returning to each environment preserves its own saved overrides without losing earlier ones.
    expect(
      resolveSpokenCallSpeechSettings({
        settings: afterLocalVoice,
        boundEnvironmentId: envOpenAi,
        serverDefault: openAiDefault,
      }),
    ).toMatchObject({
      provider: "openai-realtime",
      environmentId: envOpenAi,
      model: "gpt-realtime-2.1",
      voice: "coral",
    });
    expect(
      resolveReadAloudSettings({
        settings: afterLocalVoice,
        serverDefault: { environmentId: envOpenAi, config: openAiDefault },
      }),
    ).toMatchObject({
      provider: "openai-realtime",
      environmentId: envOpenAi,
      model: "gpt-realtime-2.1",
      voice: "coral",
    });
    expect(
      resolveSpokenCallSpeechSettings({
        settings: afterLocalVoice,
        boundEnvironmentId: envChirp,
        serverDefault: chirpDefault,
      }),
    ).toMatchObject({
      provider: "google-chirp",
      environmentId: envChirp,
      model: "",
      voice: "Aoede",
    });
    expect(
      resolveSpokenCallSpeechSettings({
        settings: afterLocalVoice,
        boundEnvironmentId: envLocal,
        serverDefault: null,
      }),
    ).toMatchObject({
      provider: "system",
      environmentId: null,
      model: "",
      voice: LOCAL_EN.voiceURI,
      localSystemVoiceOnly: true,
    });

    // Migrating a legacy single-provider inheritedProvider record keeps the first provider when editing a second.
    const legacyStored = {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "off" as const,
      environmentId: null,
      model: "gpt-realtime-2.1",
      voice: "coral",
      inheritedProvider: "openai-realtime" as const,
    };
    const migrated = mergeReadAloudSettingsUpdate(
      legacyStored,
      resolveSpokenCallSpeechSettings({
        settings: legacyStored,
        boundEnvironmentId: envChirp,
        serverDefault: chirpDefault,
      }),
      { voice: "Aoede" },
    );
    expect("inheritedProvider" in migrated).toBe(false);
    expect(
      resolveSpokenCallSpeechSettings({
        settings: migrated,
        boundEnvironmentId: envOpenAi,
        serverDefault: openAiDefault,
      }),
    ).toMatchObject({
      provider: "openai-realtime",
      model: "gpt-realtime-2.1",
      voice: "coral",
    });
    expect(
      resolveSpokenCallSpeechSettings({
        settings: migrated,
        boundEnvironmentId: envChirp,
        serverDefault: chirpDefault,
      }),
    ).toMatchObject({
      provider: "google-chirp",
      voice: "Aoede",
    });

    // Untagged legacy voices decoded from retired cloud providers do not override a server-configured system voice.
    const retiredCloudStored = {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "off" as const,
      environmentId: null,
      voice: "alloy",
    };
    const systemServerDefault = { provider: "system" as const, voice: LOCAL_EN.voiceURI };
    expect(
      resolveReadAloudSettings({
        settings: retiredCloudStored,
        serverDefault: { environmentId: envLocal, config: systemServerDefault },
      }).voice,
    ).toBe(LOCAL_EN.voiceURI);
    expect(
      resolveSpokenCallSpeechSettings({
        settings: retiredCloudStored,
        boundEnvironmentId: envLocal,
        serverDefault: systemServerDefault,
      }),
    ).toMatchObject({
      provider: "system",
      voice: LOCAL_EN.voiceURI,
      localSystemVoiceOnly: true,
    });

    // Editing an inherited cloud provider preserves an untagged legacy local voice fallback
    // without promoting it over a server-configured system voice.
    const legacyLocalStored = {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "off" as const,
      environmentId: null,
      voice: LOCAL_EN.voiceURI,
    };
    const afterCloudEdit = mergeReadAloudSettingsUpdate(
      legacyLocalStored,
      resolveSpokenCallSpeechSettings({
        settings: legacyLocalStored,
        boundEnvironmentId: envOpenAi,
        serverDefault: openAiDefault,
      }),
      { voice: "coral" },
    );
    expect(
      resolveSpokenCallSpeechSettings({
        settings: afterCloudEdit,
        boundEnvironmentId: envOpenAi,
        serverDefault: openAiDefault,
      }),
    ).toMatchObject({
      provider: "openai-realtime",
      voice: "coral",
    });
    expect(
      resolveSpokenCallSpeechSettings({
        settings: afterCloudEdit,
        boundEnvironmentId: envLocal,
        serverDefault: null,
      }),
    ).toMatchObject({
      provider: "system",
      voice: LOCAL_EN.voiceURI,
      localSystemVoiceOnly: true,
    });
    expect(
      resolveSpokenCallSpeechSettings({
        settings: afterCloudEdit,
        boundEnvironmentId: envLocal,
        serverDefault: { provider: "system", voice: "com.apple.voice.compact.en-US.Samantha" },
      }),
    ).toMatchObject({
      provider: "system",
      voice: "com.apple.voice.compact.en-US.Samantha",
      localSystemVoiceOnly: true,
    });
  });
});
