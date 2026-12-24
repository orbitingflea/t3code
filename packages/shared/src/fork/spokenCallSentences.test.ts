import { describe, expect, it } from "vite-plus/test";

import {
  resolveSpokenCallCutoff,
  shouldCountSentenceHeard,
  splitSpokenCallSentences,
} from "./spokenCallSentences.ts";

describe("splitSpokenCallSentences", () => {
  it("preserves exact character spans for Chinese and English sentences", () => {
    const text = "第一句说完了。第二句还没说完！And a third one? Wait... done.";
    const spans = splitSpokenCallSentences(text);
    expect(spans.map((span) => span.text)).toEqual([
      "第一句说完了。",
      "第二句还没说完！",
      "And a third one?",
      "Wait... done.",
    ]);
    for (const span of spans) {
      expect(text.slice(span.start, span.end)).toBe(span.text);
    }
  });

  it("splits multiline paragraphs without losing offsets", () => {
    const text = "First line.\n\n  Second paragraph! Third sentence.";
    const spans = splitSpokenCallSentences(text);
    expect(spans.map((span) => span.text)).toEqual([
      "First line.",
      "Second paragraph!",
      "Third sentence.",
    ]);
    for (const span of spans) {
      expect(text.slice(span.start, span.end)).toBe(span.text);
    }
  });
});

describe("shouldCountSentenceHeard", () => {
  it("rounds near-end interruptions up to heard and keeps mid-sentence interruptions unheard", () => {
    expect(shouldCountSentenceHeard({ playedSeconds: 1.75, totalSeconds: 2.0 })).toBe(true);
    expect(shouldCountSentenceHeard({ playedSeconds: 3.8, totalSeconds: 4.0 })).toBe(true);
    expect(shouldCountSentenceHeard({ playedSeconds: 1.0, totalSeconds: 2.0 })).toBe(false);
    expect(shouldCountSentenceHeard({ playedSeconds: 2.5, totalSeconds: null })).toBe(false);
  });
});

describe("resolveSpokenCallCutoff", () => {
  it("resolves heard and unheard slices accurately at sentence boundaries", () => {
    const text = "第一句说完了。第二句被打断。第三句没播。";
    const spans = splitSpokenCallSentences(text);

    expect(resolveSpokenCallCutoff(text, spans, 0)).toEqual({
      heardCount: 0,
      totalSentences: 3,
      cutoffCharIndex: 0,
      heardText: "",
      unheardText: text,
    });
    expect(resolveSpokenCallCutoff(text, spans, 1)).toEqual({
      heardCount: 1,
      totalSentences: 3,
      cutoffCharIndex: "第一句说完了。".length,
      heardText: "第一句说完了。",
      unheardText: "第二句被打断。第三句没播。",
    });
    expect(resolveSpokenCallCutoff(text, spans, 3)).toEqual({
      heardCount: 3,
      totalSentences: 3,
      cutoffCharIndex: text.length,
      heardText: text,
      unheardText: "",
    });
  });
});
