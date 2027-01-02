import { LIVE_VOICE_MAX_SELECTED_TEXT_CHARS } from "@t3tools/contracts/fork/voiceTurnEndpoint";
import { describe, expect, it } from "vite-plus/test";

import {
  formatLiveVoiceSelections,
  insertSelectionMarks,
  limitLiveVoiceSelections,
  liveVoiceSelectionsOf,
  normalizeLiveVoiceSelectedText,
} from "./liveVoiceSelections.ts";

const chosen = [
  { atMs: -1_500, text: "first choice" },
  { atMs: 2_000, text: "second choice" },
  { atMs: 2_100, text: "third choice" },
];

describe("live voice selections", () => {
  it("keeps the head and tail of a long selection and says how much is missing", () => {
    const text = `${"头".repeat(1_500)}${"m".repeat(1_500)}😀${"尾".repeat(1_500)}`;
    const short = normalizeLiveVoiceSelectedText(text)!;
    expect(short.length).toBeLessThanOrEqual(LIVE_VOICE_MAX_SELECTED_TEXT_CHARS);
    expect(short).toMatch(/^头+\n\[… \d+ characters omitted …\]\n尾+$/u);
    const omitted = Number(/(\d+) characters/u.exec(short)![1]);
    expect(short.match(/[头尾]/gu)!.length + omitted).toBe(text.length);
    expect(normalizeLiveVoiceSelectedText("  a\r\nb ")).toBe("a\nb");
    expect(normalizeLiveVoiceSelectedText(" \n")).toBeUndefined();
  });

  it("gives the newest selections their full text when together they are too long", () => {
    const limited = limitLiveVoiceSelections(
      Array.from({ length: 25 }, (_, index) => ({ atMs: index, text: `${index}`.repeat(1_000) })),
    );
    expect(limited.map(({ atMs }) => atMs)).toEqual(Array.from({ length: 20 }, (_, i) => i + 5));
    expect(limited[0]!.text.length).toBeLessThan(110);
    expect(limited.at(-1)!.text).toBe("24".repeat(1_000));
    expect(JSON.stringify(limited).length).toBeLessThan(15_000);
  });

  it("lists selections by time, or between the audio files they fall between", () => {
    const timed = formatLiveVoiceSelections(chosen)!;
    expect(timed).toContain("[selection 1] before speaking:\nfirst choice");
    expect(timed).toContain("[selection 2] 2.0 s:\nsecond choice");
    const pieces = formatLiveVoiceSelections(chosen, { count: 2, before: [0, 1, 1] })!;
    expect(pieces.split("\n").slice(1, -1)).toEqual([
      "[selection 1]:",
      "first choice",
      "(audio file 1 of 2)",
      "[selection 2]:",
      "second choice",
      "[selection 3]:",
      "third choice",
      "(audio file 2 of 2)",
    ]);
  });

  it("marks selections in a transcript without changing its words", () => {
    const transcript = "Rename this to that please.";
    const offsets = [0, 9, 19];
    expect(
      insertSelectionMarks({ transcript, offsets, selections: chosen, style: "numbered" }),
    ).toBe("[selection 1] Rename [selection 2] this to that [selection 3] please.");
    expect(
      insertSelectionMarks({
        transcript,
        offsets: [0, 11, 27],
        selections: [{ atMs: 0, text: "x", held: true }, chosen[1]!, chosen[2]!],
        style: "excerpt",
      }),
    ).toBe('Rename this [selected: "second choice"] to that please. [selected: "third choice"]');
    expect(
      insertSelectionMarks({
        transcript: "Ship it 🚀🎉",
        offsets: [9],
        selections: chosen.slice(0, 1),
        style: "numbered",
      }),
    ).toBe("Ship it [selection 1] 🚀🎉");
    expect(
      insertSelectionMarks({ transcript, offsets: [0], selections: chosen, style: "numbered" }),
    ).toBe(transcript);
  });

  it("keeps legacy selectedText untimed and omits inline marks for it", () => {
    const legacy = liveVoiceSelectionsOf({ selectedText: "chosen at end" });
    expect(legacy).toEqual([{ text: "chosen at end" }]);
    const formatted = formatLiveVoiceSelections(legacy)!;
    expect(formatted).toContain("[selection 1]:\nchosen at end");
    expect(formatted).not.toContain("before speaking");
    expect(formatted).not.toContain("Times are seconds");
    expect(
      insertSelectionMarks({
        transcript: "Look at this please.",
        offsets: [0],
        selections: legacy,
        style: "numbered",
      }),
    ).toBe("Look at this please.");
  });

  it("withholds webhook tokens before shortening long or budgeted selections", () => {
    const secret = "s".repeat(43);
    const webhookUrl = `https://t3.test/api/hooks/h/${secret}`;
    const longSelection = `${"a".repeat(2_200)} ${webhookUrl}`;
    const normalized = normalizeLiveVoiceSelectedText(longSelection)!;
    expect(normalized).toContain("[withheld]");
    expect(normalized).not.toContain("sssss");

    const budgeted = limitLiveVoiceSelections([
      { atMs: 1_000, text: `${"a".repeat(200)} ${webhookUrl}` },
      ...Array.from({ length: 14 }, (_, index) => ({
        atMs: 2_000 + index,
        text: `${index}`.repeat(1_000),
      })),
    ]);
    expect(budgeted[0]!.text).toContain("[withheld]");
    expect(budgeted[0]!.text).not.toContain("sssss");

    const held = limitLiveVoiceSelections([
      { atMs: 0, text: `${"a".repeat(200)} ${webhookUrl}`, held: true },
    ]);
    expect(held[0]!.text).toContain("[withheld]");
    expect(held[0]!.text).not.toContain("sssss");
  });
});
