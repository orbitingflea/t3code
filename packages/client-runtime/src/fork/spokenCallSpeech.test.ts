import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts/readAloud";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  isSilentSpokenCallReply,
  SPOKEN_CALL_SILENT_REPLY,
} from "@t3tools/shared/fork/liveVoicePrompt";
import { describe, expect, it } from "vite-plus/test";

import {
  isPotentialSilentSpokenCallPrefix,
  resolveSpokenCallSpeechSettings,
  sanitizeSpokenCallText,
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

  it("streams sentences incrementally while holding back partial tables, unclosed code fences, and silent prefixes", () => {
    const extractor = new SpokenCallSentenceExtractor();
    extractor.seedExisting([{ id: "old-1", text: "Old message.", completed: true }]);

    // Pre-existing and prepended older paginated history must never emit.
    expect(
      extractor.pushItems([
        { id: "older-history-0", text: "Ancient reply.", completed: true },
        { id: "old-1", text: "Old message.", completed: true },
      ]),
    ).toEqual([]);

    expect(extractor.pushItems([{ id: "silent-1", text: "[SIL", completed: false }])).toEqual([]);
    expect(extractor.pushItems([{ id: "silent-1", text: "[SILENT]", completed: true }])).toEqual(
      [],
    );

    expect(
      extractor.pushItems([
        { id: "old-1", text: "Old message.", completed: true },
        { id: "msg-1", text: "我先帮你查一下。正在打开日志", completed: false },
      ]),
    ).toEqual([{ itemId: "msg-1", text: "我先帮你查一下。" }]);

    expect(
      extractor.pushItems([
        { id: "old-1", text: "Old message.", completed: true },
        {
          id: "msg-1",
          text: "我先帮你查一下。正在打开日志。\n```bash\necho hi",
          completed: false,
        },
      ]),
    ).toEqual([{ itemId: "msg-1", text: "正在打开日志。" }]);

    // Partial streaming table header + first separator pipe must NOT emit as prose or shift counts.
    expect(
      extractor.pushItems([
        { id: "old-1", text: "Old message.", completed: true },
        {
          id: "msg-1",
          text: "我先帮你查一下。正在打开日志。\n```bash\necho hi\n```\n| Col A | Col B |\n|",
          completed: false,
        },
      ]),
    ).toEqual([]);

    expect(
      extractor.pushItems([
        { id: "old-1", text: "Old message.", completed: true },
        {
          id: "msg-1",
          text: "我先帮你查一下。正在打开日志。\n```bash\necho hi\n```\n| Col A | Col B |\n| --- | --- |\n| 1 | 2 |\n\n结果大概是 1.35 倍。",
          completed: false,
        },
      ]),
    ).toEqual([{ itemId: "msg-1", text: "结果大概是 1.35 倍。" }]);

    expect(
      extractor.pushItems([
        { id: "old-1", text: "Old message.", completed: true },
        {
          id: "msg-1",
          text: "我先帮你查一下。正在打开日志。\n```bash\necho hi\n```\n| Col A | Col B |\n| --- | --- |\n| 1 | 2 |\n\n结果大概是 1.35 倍。还需要别的吗",
          completed: true,
        },
      ]),
    ).toEqual([{ itemId: "msg-1", text: "还需要别的吗." }]);

    expect(
      extractor.pushItems([
        { id: "old-1", text: "Old message.", completed: true },
        {
          id: "msg-1",
          text: "我先帮你查一下。正在打开日志。\n```bash\necho hi\n```\n| Col A | Col B |\n| --- | --- |\n| 1 | 2 |\n\n结果大概是 1.35 倍。还需要别的吗",
          completed: true,
        },
        { id: "msg-2", text: "Found it! It is ready.", completed: true },
      ]),
    ).toEqual([
      { itemId: "msg-2", text: "Found it!" },
      { itemId: "msg-2", text: "It is ready." },
    ]);
  });

  it("suppresses interrupted active turns across follow-up messages while still speaking future turns", () => {
    const extractor = new SpokenCallSentenceExtractor();
    expect(
      extractor.pushItems([
        { id: "msg-a", text: "First sentence. Second", completed: false, turnKey: "u1:r1" },
      ]),
    ).toEqual([{ itemId: "msg-a", text: "First sentence." }]);

    extractor.suppressActive();

    // Remaining text in the interrupted message and a post-tool-call message in the same turn stay silent.
    expect(
      extractor.pushItems([
        {
          id: "msg-a",
          text: "First sentence. Second sentence is done.",
          completed: true,
          turnKey: "u1:r1",
        },
        { id: "msg-a2", text: "Done.", completed: true, turnKey: "u1:r1" },
      ]),
    ).toEqual([]);

    // Next user turn speaks normally.
    expect(
      extractor.pushItems([
        {
          id: "msg-a",
          text: "First sentence. Second sentence is done.",
          completed: true,
          turnKey: "u1:r1",
        },
        { id: "msg-a2", text: "Done.", completed: true, turnKey: "u1:r1" },
        { id: "msg-b", text: "Got it, switching now.", completed: true, turnKey: "u2:r2" },
      ]),
    ).toEqual([{ itemId: "msg-b", text: "Got it, switching now." }]);
  });

  it("splits a long opening sentence at its first clause boundary without breaking short replies", () => {
    const extractor = new SpokenCallSentenceExtractor();
    expect(
      extractor.pushItems([
        {
          id: "msg-long",
          text: "我已经把你刚才提到的语音延迟日志拉出来了，",
          completed: false,
        },
      ]),
    ).toEqual([]);

    expect(
      extractor.pushItems([
        {
          id: "msg-long",
          text: "我已经把你刚才提到的语音延迟日志拉出来了，最主要卡在服务端整句等待",
          completed: false,
        },
      ]),
    ).toEqual([{ itemId: "msg-long", text: "我已经把你刚才提到的语音延迟日志拉出来了，" }]);

    expect(
      extractor.pushItems([
        {
          id: "msg-long",
          text: "我已经把你刚才提到的语音延迟日志拉出来了，最主要卡在服务端整句等待。后面改成流式就快多了。",
          completed: true,
        },
      ]),
    ).toEqual([
      { itemId: "msg-long", text: "最主要卡在服务端整句等待。" },
      { itemId: "msg-long", text: "后面改成流式就快多了。" },
    ]);

    expect(
      extractor.pushItems([
        {
          id: "msg-bold",
          text: "**Please confirm, then proceed",
          completed: false,
        },
      ]),
    ).toEqual([{ itemId: "msg-bold", text: "**Please confirm," }]);

    expect(
      extractor.pushItems([
        {
          id: "msg-bold",
          text: "**Please confirm, then proceed**",
          completed: true,
        },
      ]),
    ).toEqual([{ itemId: "msg-bold", text: "then proceed." }]);
  });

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
      },
      boundEnvironmentId: envId,
    });
    expect(explicitResolved.provider).toBe("openai-realtime");
    expect(explicitResolved.environmentId).toBe(envId);
  });
});
