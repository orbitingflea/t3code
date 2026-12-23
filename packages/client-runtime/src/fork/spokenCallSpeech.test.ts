import { DEFAULT_READ_ALOUD_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isPotentialSilentSpokenCallPrefix,
  isSilentSpokenCallReply,
  resolveSpokenCallSpeechSettings,
  sanitizeSpokenCallText,
  SPOKEN_CALL_SILENT_REPLY,
  SpokenCallSentenceExtractor,
} from "./spokenCallSpeech.ts";

describe("spokenCallSpeech", () => {
  it("recognizes silent replies and streaming prefixes", () => {
    expect(isSilentSpokenCallReply(SPOKEN_CALL_SILENT_REPLY)).toBe(true);
    expect(isSilentSpokenCallReply("  [SILENT]\n")).toBe(true);
    expect(isSilentSpokenCallReply("[SILENT] okay")).toBe(false);

    expect(isPotentialSilentSpokenCallPrefix("")).toBe(true);
    expect(isPotentialSilentSpokenCallPrefix("[")).toBe(true);
    expect(isPotentialSilentSpokenCallPrefix("[SIL")).toBe(true);
    expect(isPotentialSilentSpokenCallPrefix("[SILENT]  ")).toBe(true);
    expect(isPotentialSilentSpokenCallPrefix("[SILENT] hello")).toBe(false);
    expect(isPotentialSilentSpokenCallPrefix("Sure")).toBe(false);
  });

  it("reuses readAloudSpeech to skip fenced code blocks and tables without injecting canned text", () => {
    const markdown = [
      "I checked the config.",
      "",
      "```ts",
      "const secret = 42;",
      "```",
      "",
      "| Name | Value |",
      "| --- | --- |",
      "| CPU | 90% |",
      "",
      "See [the report](https://example.com/report) and https://example.com/raw/link.",
      "Updated /workspace/project/apps/web/src/app.tsx.",
    ].join("\n");

    const spoken = sanitizeSpokenCallText(markdown);
    expect(spoken).toContain("I checked the config.");
    expect(spoken).toContain("the report");
    expect(spoken).toContain("app.tsx");
    expect(spoken).not.toContain("const secret");
    expect(spoken).not.toContain("CPU");
    expect(spoken).not.toContain("https://");
    expect(spoken).not.toContain("/workspace/project");

    expect(sanitizeSpokenCallText("```ts\nconst x = 1;\n```")).toBe("");
    expect(sanitizeSpokenCallText("| A | B |\n|---|---|\n| 1 | 2 |")).toBe("");
  });

  it("streams sentences incrementally in English and Chinese while holding back unclosed code fences, tables, and silent prefixes", () => {
    const extractor = new SpokenCallSentenceExtractor();
    extractor.seedExisting([{ id: "old-1", text: "Old message.", completed: true }]);

    expect(extractor.pushItems([{ id: "old-1", text: "Old message.", completed: true }])).toEqual(
      [],
    );

    expect(extractor.pushItems([{ id: "silent-1", text: "[SIL", completed: false }])).toEqual([]);
    expect(extractor.pushItems([{ id: "silent-1", text: "[SILENT]", completed: true }])).toEqual(
      [],
    );

    expect(
      extractor.pushItems([
        { id: "msg-1", text: "我先帮你查一下。正在打开日志", completed: false },
      ]),
    ).toEqual([{ itemId: "msg-1", text: "我先帮你查一下。" }]);

    expect(
      extractor.pushItems([
        {
          id: "msg-1",
          text: "我先帮你查一下。正在打开日志。\n```bash\necho hi",
          completed: false,
        },
      ]),
    ).toEqual([{ itemId: "msg-1", text: "正在打开日志。" }]);

    expect(
      extractor.pushItems([
        {
          id: "msg-1",
          text: "我先帮你查一下。正在打开日志。\n```bash\necho hi\n```\n| Col |\n| --- |\n| Val |\n\n结果大概是 1.35 倍。",
          completed: false,
        },
      ]),
    ).toEqual([{ itemId: "msg-1", text: "结果大概是 1.35 倍。" }]);

    expect(
      extractor.pushItems([
        {
          id: "msg-1",
          text: "我先帮你查一下。正在打开日志。\n```bash\necho hi\n```\n| Col |\n| --- |\n| Val |\n\n结果大概是 1.35 倍。还需要别的吗",
          completed: true,
        },
      ]),
    ).toEqual([{ itemId: "msg-1", text: "还需要别的吗." }]);

    expect(
      extractor.pushItems([
        {
          id: "msg-1",
          text: "我先帮你查一下。正在打开日志。\n```bash\necho hi\n```\n| Col |\n| --- |\n| Val |\n\n结果大概是 1.35 倍。还需要别的吗",
          completed: true,
        },
        { id: "msg-2", text: "Found it! It is ready.", completed: true },
      ]),
    ).toEqual([
      { itemId: "msg-2", text: "Found it!" },
      { itemId: "msg-2", text: "It is ready." },
    ]);
  });

  it("suppresses interrupted active messages while still speaking future turns", () => {
    const extractor = new SpokenCallSentenceExtractor();
    expect(
      extractor.pushItems([{ id: "msg-a", text: "First sentence. Second", completed: false }]),
    ).toEqual([{ itemId: "msg-a", text: "First sentence." }]);

    extractor.suppressActive();

    expect(
      extractor.pushItems([
        { id: "msg-a", text: "First sentence. Second sentence is done.", completed: true },
      ]),
    ).toEqual([]);

    expect(
      extractor.pushItems([
        { id: "msg-a", text: "First sentence. Second sentence is done.", completed: true },
        { id: "msg-b", text: "Got it, switching now.", completed: true },
      ]),
    ).toEqual([{ itemId: "msg-b", text: "Got it, switching now." }]);
  });

  it("resolves spoken call speech settings with provider fallback", () => {
    const envId = EnvironmentId.make("env-1");

    const openAiResolved = resolveSpokenCallSpeechSettings({
      settings: DEFAULT_READ_ALOUD_SETTINGS,
      boundEnvironmentId: envId,
      availability: { openAiRealtimeAvailable: true, googleChirpAvailable: true },
    });
    expect(openAiResolved.provider).toBe("openai-realtime");
    expect(openAiResolved.model).toBe("gpt-realtime-2.1-mini");
    expect(openAiResolved.speed).toBe(1.35);
    expect(openAiResolved.environmentId).toBe(envId);

    const chirpResolved = resolveSpokenCallSpeechSettings({
      settings: DEFAULT_READ_ALOUD_SETTINGS,
      boundEnvironmentId: envId,
      availability: { openAiRealtimeAvailable: false, googleChirpAvailable: true },
    });
    expect(chirpResolved.provider).toBe("google-chirp");
    expect(chirpResolved.model).toBe("chirp3-hd");

    const systemResolved = resolveSpokenCallSpeechSettings({
      settings: DEFAULT_READ_ALOUD_SETTINGS,
      boundEnvironmentId: envId,
    });
    expect(systemResolved.provider).toBe("system");
  });
});
