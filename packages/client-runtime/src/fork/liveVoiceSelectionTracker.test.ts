import { describe, expect, it } from "vite-plus/test";

import { LiveVoiceSelectionTracker } from "./liveVoiceSelectionTracker.ts";

const page = {};

describe("LiveVoiceSelectionTracker", () => {
  it("keeps selections made shortly before and during speech, even ones already cleared", () => {
    const tracker = new LiveVoiceSelectionTracker();
    tracker.record(page, "long gone", 0);
    tracker.record(page, "just before", 9_000);
    tracker.record(page, "", 9_500);
    tracker.record(page, "during", 13_000);
    tracker.record(page, "after the last word", 17_000);
    expect(tracker.take({ threadKey: "a", startedAt: 12_000, durationMs: 4_000 })).toEqual([
      { atMs: -12_000, text: "long gone" },
      { atMs: -3_000, text: "just before" },
      { atMs: 1_000, text: "during" },
      { atMs: 4_000, text: "after the last word" },
    ]);
  });

  it("drops a selection cleared long before speech, and keeps one still on screen", () => {
    const tracker = new LiveVoiceSelectionTracker();
    tracker.record(page, "cleared", 0);
    tracker.record(page, "", 1_000);
    tracker.record(page, "still selected", 2_000);
    expect(tracker.take({ threadKey: "a", startedAt: 60_000, durationMs: 1_000 })).toEqual([
      { atMs: -58_000, text: "still selected" },
    ]);
  });

  it("sends each selection once, and only notes one that stays selected for the next message", () => {
    const tracker = new LiveVoiceSelectionTracker();
    const take = (startedAt: number, utteranceId?: string, threadKey = "a") =>
      tracker.take({ threadKey, startedAt, durationMs: 1_000, utteranceId });
    tracker.record(page, "chosen", 0);
    expect(take(1_000, "u1")).toEqual([{ atMs: -1_000, text: "chosen" }]);
    expect(take(2_000, "u1")).toEqual([]);
    expect(take(5_000, "u2")).toEqual([{ atMs: 0, text: "chosen", held: true }]);
    expect(take(6_000, "u2")).toEqual([]);
    expect(take(8_000, undefined, "b")).toEqual([{ atMs: -8_000, text: "chosen" }]);
    tracker.record(page, "", 9_500);
    expect(take(10_000, undefined, "b")).toEqual([]);
  });

  it("keeps what each place has selected, whatever is cleared elsewhere", () => {
    const tracker = new LiveVoiceSelectionTracker();
    const terminal = {};
    const take = (startedAt: number) =>
      tracker.take({ threadKey: "a", startedAt, durationMs: 5_000 });
    tracker.record(page, "in the chat", 0);
    tracker.record(terminal, "in the terminal", 1_000);
    expect(take(2_000)).toEqual([
      { atMs: -2_000, text: "in the chat" },
      { atMs: -1_000, text: "in the terminal" },
    ]);
    tracker.record(terminal, "", 11_000);
    tracker.record(page, "chosen next", 12_000);
    expect(take(10_000)).toEqual([
      { atMs: 0, text: "in the chat", held: true },
      { atMs: 0, text: "in the terminal", held: true },
      { atMs: 2_000, text: "chosen next" },
    ]);
  });
});
