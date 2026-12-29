import {
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
  type SpeechSynthesisCatalog,
} from "@t3tools/contracts/readAloud";
import type { CloudSpeechKeys } from "@t3tools/contracts/speech";
import { describe, expect, it } from "vite-plus/test";
import type { PreparedConnection } from "../connection/model.ts";
import {
  canConfigureSpeechProvider,
  checkAnySpeechProviderReadiness,
  checkSpeechProviderReadiness,
  resolveInstalledLocalSpeechModel,
} from "./speechProviderReadiness.ts";

const conn = (label: string) => ({ label }) as PreparedConnection;
const prepared = conn("Mac");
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
  it("refuses when disconnected or lacking permission", async () => {
    const unused = async () => {
      throw new Error("should not fetch");
    };
    const disconnected = await checkSpeechProviderReadiness({
      prepared: null,
      provider: "openai-realtime",
      environmentLabel: "Mac",
      getCatalog: unused,
      getKeys: unused,
    });
    const denied = await checkSpeechProviderReadiness({
      prepared,
      canUse: false,
      provider: "local",
      environmentLabel: "Mac",
      getCatalog: unused,
      getKeys: unused,
    });
    expect(disconnected).toEqual({ status: "unavailable", message: "Connect to Mac to continue." });
    expect(denied).toEqual({ status: "unavailable", message: "Connect to Mac to continue." });
  });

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
        getKeys: async () => noKeys,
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

  it("checks readiness across connected environments", async () => {
    const linux = conn("Linux");
    const empty = await checkAnySpeechProviderReadiness({
      connections: [],
      provider: "google-chirp",
    });
    expect(empty.status).toBe("unavailable");
    const ready = await checkAnySpeechProviderReadiness({
      connections: [prepared, linux],
      provider: "google-chirp",
      getCatalog: async (c) => ({
        ...EMPTY_SPEECH_SYNTHESIS_CATALOG,
        hostAuthAvailable: c === linux,
      }),
      getKeys: async () => noKeys,
    });
    expect(ready).toMatchObject({ status: "ready", model: "" });
    const errored = await checkAnySpeechProviderReadiness({
      connections: [prepared, linux],
      provider: "google-chirp",
      getCatalog: async (c) => {
        if (c === linux) throw new Error("offline");
        return { ...EMPTY_SPEECH_SYNTHESIS_CATALOG, hostAuthAvailable: false };
      },
      getKeys: async () => noKeys,
    });
    expect(errored.status).toBe("error");
  });

  it("marks policy-blocked catalogs so clients do not offer key configuration", async () => {
    const policyBlockedCatalog = {
      ...EMPTY_SPEECH_SYNTHESIS_CATALOG,
      apiKeyProvider: "openai" as const,
      hostAuthAvailable: false,
      error: "OpenAI speech credentials are blocked by this environment's managed policy.",
      errorReason: "policy-blocked" as const,
    };
    const blocked = await checkSpeechProviderReadiness({
      prepared,
      provider: "openai-realtime",
      environmentLabel: "Mac",
      supportsSettingsKey: true,
      getCatalog: async () => policyBlockedCatalog,
      getKeys: async () => noKeys,
    });
    expect(blocked).toMatchObject({
      status: "unavailable",
      policyBlocked: true,
    });
    expect(canConfigureSpeechProvider(blocked, "openai-realtime", true, true)).toBe(false);

    const blockedWithKeyError = await checkSpeechProviderReadiness({
      prepared,
      provider: "openai-realtime",
      environmentLabel: "Mac",
      supportsSettingsKey: true,
      getCatalog: async () => policyBlockedCatalog,
      getKeys: async () => {
        throw new Error("keys lookup failed");
      },
    });
    expect(blockedWithKeyError).toEqual(blocked);
  });
});
