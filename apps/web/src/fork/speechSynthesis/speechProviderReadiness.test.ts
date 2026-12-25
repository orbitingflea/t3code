import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import {
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
  type SpeechSynthesisCatalog,
} from "@t3tools/contracts/readAloud";
import type { CloudSpeechKeys } from "@t3tools/contracts/speech";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  checkSpeechProviderReadiness,
  resolveInstalledLocalSpeechModel,
} from "./speechProviderReadiness";

const prepared = {} as PreparedConnection;
const noKeys: CloudSpeechKeys = { openai: false, xai: false };
const openAiKeys: CloudSpeechKeys = { openai: true, xai: false };
const local = (states: ReadonlyArray<readonly [string, "downloadable" | "installed"]>) => ({
  ...EMPTY_SPEECH_SYNTHESIS_CATALOG,
  defaultModel: "kokoro",
  models: states.map(([id, state]) => ({
    id,
    name: id,
    voices: ["v1"],
    install: { state, size: 100 },
  })),
});

describe("speechProviderReadiness", () => {
  it("resolves an installed local model and refuses when none is installed", async () => {
    const none = local([["kokoro", "downloadable"]]);
    const fallback = local([
      ["kokoro", "downloadable"],
      ["supertonic", "installed"],
    ]);
    expect(resolveInstalledLocalSpeechModel(none)).toBeNull();
    expect(resolveInstalledLocalSpeechModel(fallback)).toBe("supertonic");
    const run = (catalog: SpeechSynthesisCatalog) =>
      checkSpeechProviderReadiness({
        prepared,
        provider: "local",
        environmentLabel: "Mac",
        getCatalog: async () => catalog,
        getKeys: vi.fn(),
      });
    expect((await run(none)).status).toBe("unavailable");
    expect(await run(fallback)).toMatchObject({ status: "ready", model: "supertonic" });
  });

  type Cloud = "openai-realtime" | "google-chirp" | "xai" | "openrouter" | "elevenlabs";
  const cases: ReadonlyArray<
    readonly [Cloud, Partial<SpeechSynthesisCatalog>, CloudSpeechKeys | "err", boolean, string]
  > = [
    ["openai-realtime", { hostAuthAvailable: true }, noKeys, true, "ready"],
    ["openai-realtime", { hostAuthAvailable: false }, openAiKeys, true, "ready"],
    ["openai-realtime", { hostAuthAvailable: false }, noKeys, true, "unavailable"],
    ["openai-realtime", { hostAuthAvailable: false }, openAiKeys, false, "unavailable"],
    ["openai-realtime", { hostAuthAvailable: false }, "err", true, "error"],
    ["google-chirp", { hostAuthAvailable: true }, noKeys, false, "ready"],
    ["google-chirp", { error: "Missing creds." }, noKeys, false, "unavailable"],
    ["xai", {}, openAiKeys, true, "unavailable"],
    ["xai", {}, { openai: false, xai: true }, true, "ready"],
    ["openrouter", {}, noKeys, true, "unavailable"],
    ["elevenlabs", {}, { ...noKeys, elevenlabs: true }, true, "ready"],
  ];

  it.each(cases)("checks %s readiness", async (provider, catalog, keys, allowKey, expected) => {
    const res = await checkSpeechProviderReadiness({
      prepared,
      provider,
      environmentLabel: "Mac",
      supportsSettingsKey: allowKey,
      getCatalog: async () => ({ ...EMPTY_SPEECH_SYNTHESIS_CATALOG, ...catalog }),
      getKeys: async () => {
        if (keys === "err") throw new Error("network");
        return keys;
      },
    });
    expect(res.status).toBe(expected);
  });
});
