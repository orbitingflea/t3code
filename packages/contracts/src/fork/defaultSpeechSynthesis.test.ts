import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_READ_ALOUD_SETTINGS,
  ReadAloudSettings,
  SpeechSynthesisError,
} from "../readAloud.ts";
import { DEFAULT_SERVER_SETTINGS, ServerSettings, ServerSettingsPatch } from "../settings.ts";

const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);

describe("defaultSpeechSynthesis server setting", () => {
  it("defaults to null so no paid vendor is hardcoded in code", () => {
    expect(DEFAULT_SERVER_SETTINGS.defaultSpeechSynthesis).toBeNull();
    expect(decodeServerSettings({}).defaultSpeechSynthesis).toBeNull();
  });

  it("round-trips configured provider, model, and voice", () => {
    const configured = {
      provider: "openai-realtime" as const,
      model: "gpt-realtime-2.1-mini",
      voice: "marin",
    };
    const decoded = decodeServerSettings({ defaultSpeechSynthesis: configured });
    expect(decoded.defaultSpeechSynthesis).toEqual(configured);
    expect(encodeServerSettings(decoded).defaultSpeechSynthesis).toEqual(configured);
    expect(decodeServerSettingsPatch({ defaultSpeechSynthesis: configured })).toEqual({
      defaultSpeechSynthesis: configured,
    });
    expect(decodeServerSettingsPatch({ defaultSpeechSynthesis: null })).toEqual({
      defaultSpeechSynthesis: null,
    });
  });

  it("decodes unknown providers in settings.json forward-compatibly to null while rejecting invalid patches", () => {
    expect(
      decodeServerSettings({
        defaultSpeechSynthesis: { provider: "future-provider", model: "v2" },
      }).defaultSpeechSynthesis,
    ).toBeNull();
    expect(() =>
      decodeServerSettingsPatch({
        defaultSpeechSynthesis: { provider: "future-provider" },
      }),
    ).toThrow();
  });

  it("produces informative missing-key messages explicitly stating the API key or credentials are missing", () => {
    const openaiError = new SpeechSynthesisError({
      provider: "openai-realtime",
      reason: "missing-key",
    });
    expect(openaiError.message).toContain("OpenAI API key is missing");
    expect(openaiError.message).toContain("OPENAI_API_KEY");

    const chirpError = new SpeechSynthesisError({
      provider: "google-chirp",
      reason: "missing-key",
    });
    expect(chirpError.message).toContain("Google Cloud credentials are missing");

    const xaiError = new SpeechSynthesisError({
      provider: "xai",
      reason: "missing-key",
    });
    expect(xaiError.message).toContain("Grok TTS API key is missing");
  });

  it("reports managed-policy blocks without claiming credentials are missing", () => {
    const openaiError = new SpeechSynthesisError({
      provider: "openai-realtime",
      reason: "policy-blocked",
    });
    expect(openaiError.message).toContain("managed policy");
    expect(openaiError.message).not.toContain("missing");
    expect(openaiError.message).not.toContain("OPENAI_API_KEY");

    const chirpError = new SpeechSynthesisError({
      provider: "google-chirp",
      reason: "policy-blocked",
    });
    expect(chirpError.message).toContain("managed policy");
    expect(chirpError.message).not.toContain("missing");
    expect(chirpError.message).not.toContain("GOOGLE_CLOUD_TTS_API_KEY");

    const xaiError = new SpeechSynthesisError({
      provider: "xai",
      reason: "policy-blocked",
    });
    expect(xaiError.message).toContain("managed policy");
    expect(xaiError.message).not.toContain("missing");
  });

  it("round-trips per-provider inheritedOverrides in ReadAloudSettings", () => {
    const decodeReadAloud = Schema.decodeUnknownSync(ReadAloudSettings);
    const encodeReadAloud = Schema.encodeSync(ReadAloudSettings);
    const isReadAloud = Schema.is(ReadAloudSettings);
    const saved = {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      inheritedOverrides: {
        "openai-realtime": { model: "gpt-realtime-2.1", voice: "coral" },
        "google-chirp": { voice: "Aoede" },
        system: { voice: "local-samantha" },
      },
    };
    const decoded = decodeReadAloud(saved);
    expect(decoded.inheritedOverrides).toEqual(saved.inheritedOverrides);
    expect(encodeReadAloud(decoded).inheritedOverrides).toEqual(saved.inheritedOverrides);
    expect(isReadAloud(decoded)).toBe(true);
  });
});
