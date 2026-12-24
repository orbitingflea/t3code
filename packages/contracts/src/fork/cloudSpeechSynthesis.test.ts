import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import {
  CloudSpeechSynthesisProvider,
  DEFAULT_READ_ALOUD_SETTINGS,
  READ_ALOUD_LABELS,
  READ_ALOUD_SPEEDS,
  ReadAloudSettings,
  SpeechSynthesisError,
  SpeechSynthesisRequest,
} from "../readAloud.ts";
import {
  DEFAULT_READ_ALOUD_SPEED,
  cloudSpeechSynthesisApiKeyProvider,
  cloudSpeechSynthesisCompanyName,
  cloudSpeechSynthesisHostAuthDescription,
  cloudSpeechSynthesisHostAuthSummary,
  cloudSpeechSynthesisSupportsHostAuth,
} from "./cloudSpeechSynthesis.ts";

const decodeReadAloudSettings = Schema.decodeUnknownSync(ReadAloudSettings);
const decodeSpeechSynthesisRequest = Schema.decodeSync(SpeechSynthesisRequest);

describe("fork cloud speech synthesis contracts", () => {
  it("exposes OpenAI Realtime and Google Chirp 3 HD with 1.35x default speed", () => {
    expect(CloudSpeechSynthesisProvider.literals).toEqual(
      expect.arrayContaining(["openai-realtime", "google-chirp"]),
    );
    expect(READ_ALOUD_LABELS["openai-realtime"]).toBe("OpenAI Realtime");
    expect(READ_ALOUD_LABELS["google-chirp"]).toBe("Google Chirp 3 HD");
    expect(DEFAULT_READ_ALOUD_SPEED).toBe(1.35);
    expect(DEFAULT_READ_ALOUD_SETTINGS.speed).toBe(1.35);
    expect(READ_ALOUD_SPEEDS).toContain(1.35);
  });

  it("decodes new providers while keeping retired legacy openai disabled", () => {
    expect(
      decodeReadAloudSettings({ ...DEFAULT_READ_ALOUD_SETTINGS, provider: "openai-realtime" })
        .provider,
    ).toBe("openai-realtime");
    expect(
      decodeReadAloudSettings({ ...DEFAULT_READ_ALOUD_SETTINGS, provider: "google-chirp" })
        .provider,
    ).toBe("google-chirp");
    expect(
      decodeReadAloudSettings({ ...DEFAULT_READ_ALOUD_SETTINGS, provider: "openai" }).provider,
    ).toBe("off");
  });

  it("defaults omitted synthesis request speed to 1.35x", () => {
    const decoded = decodeSpeechSynthesisRequest({
      text: "Hello",
      model: "",
      voice: "",
      language: "auto",
    });
    expect(decoded.speed).toBe(1.35);
  });

  it("maps apiKeyProvider, company names, host auth, and google-chirp error messages", () => {
    expect(cloudSpeechSynthesisApiKeyProvider("openai-realtime")).toBe("openai");
    expect(cloudSpeechSynthesisApiKeyProvider("google-chirp")).toBeNull();
    expect(cloudSpeechSynthesisApiKeyProvider("xai")).toBe("xai");
    expect(cloudSpeechSynthesisCompanyName("openai-realtime")).toBe("OpenAI");
    expect(cloudSpeechSynthesisCompanyName("google-chirp")).toBe("Google Cloud");
    expect(cloudSpeechSynthesisSupportsHostAuth("openai-realtime")).toBe(true);
    expect(cloudSpeechSynthesisSupportsHostAuth("google-chirp")).toBe(true);
    expect(cloudSpeechSynthesisSupportsHostAuth("xai")).toBe(false);
    expect(cloudSpeechSynthesisHostAuthDescription("Google Cloud", "Laptop")).toContain(
      "Google Cloud",
    );
    expect(cloudSpeechSynthesisHostAuthSummary("OpenAI", "Laptop", true)).toContain(
      "API key saved in Settings",
    );

    expect(
      new SpeechSynthesisError({ provider: "google-chirp", reason: "missing-key" }).message,
    ).toContain("Google Cloud credentials");
    expect(
      new SpeechSynthesisError({ provider: "openai-realtime", reason: "missing-key" }).message,
    ).toContain("OpenAI Realtime");
  });
});
