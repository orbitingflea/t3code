import { describe, expect, it } from "vite-plus/test";

import { LiveVoiceSelectionTracker } from "./liveVoiceSelectionTracker.ts";

const page = {};

describe("LiveVoiceSelectionTracker", () => {
  it("keeps selections made shortly before and during speech, and leaves post-speech ones for later", () => {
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
    ]);
    expect(tracker.take({ threadKey: "a", startedAt: 18_000, durationMs: 4_000 })).toEqual([
      { atMs: -1_000, text: "after the last word" },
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

  it("does not mark selections dropped by the selection limit as sent", () => {
    const tracker = new LiveVoiceSelectionTracker();
    const terminal = {};
    tracker.record(terminal, "pinned terminal output", 0);
    for (let index = 1; index <= 20; index += 1) {
      tracker.record(page, `selection ${index}`, index * 100);
    }
    const first = tracker.take({ threadKey: "a", startedAt: 1_000, durationMs: 3_000 });
    expect(first).toHaveLength(20);
    expect(first.some((item) => item.text === "pinned terminal output")).toBe(false);

    const second = tracker.take({ threadKey: "a", startedAt: 5_000, durationMs: 1_000 });
    expect(second).toContainEqual({ atMs: -5_000, text: "pinned terminal output" });
  });

  it("keeps full text in a queued message when an earlier send fails before markSent", () => {
    const tracker = new LiveVoiceSelectionTracker();
    tracker.record(page, "important error trace", 0);
    const firstBatch = tracker.prepare({ threadKey: "a", startedAt: 1_000, durationMs: 1_000 });
    const secondBatch = tracker.prepare({ threadKey: "a", startedAt: 3_000, durationMs: 1_000 });

    const first = firstBatch.resolve();
    expect(first.selections).toEqual([{ atMs: -1_000, text: "important error trace" }]);
    // Simulate first dispatch failing: markSent() is not called.
    const second = secondBatch.resolve();
    expect(second.selections).toEqual([{ atMs: -3_000, text: "important error trace" }]);

    // Once the second send succeeds, a later message gets held: true.
    second.markSent();
    expect(tracker.take({ threadKey: "a", startedAt: 5_000, durationMs: 1_000 })).toEqual([
      { atMs: 0, text: "important error trace", held: true },
    ]);
  });

  it("drops selections cleared during an environment switch even when speech starts at or before the clear", () => {
    const tracker = new LiveVoiceSelectionTracker();
    tracker.record(page, "previous environment secret", 1_000);
    tracker.changeEnvironment(5_000);
    tracker.record(page, "", 5_000);

    expect(tracker.take({ threadKey: "env-b:t1", startedAt: 4_700, durationMs: 1_000 })).toEqual(
      [],
    );
    expect(tracker.take({ threadKey: "env-b:t1", startedAt: 5_000, durationMs: 1_000 })).toEqual(
      [],
    );
  });

  it("keeps selections still held after an environment switch and drops pre-switch ones cleared by resetSources", () => {
    const tracker = new LiveVoiceSelectionTracker();
    const shared = {};
    const nextEnv = {};
    tracker.record(page, "old env text", 1_000);
    tracker.record(shared, "still selected", 1_500);
    tracker.changeEnvironment(5_000, () => {
      tracker.record(page, "", 5_002);
      tracker.record(nextEnv, "new env text", 5_002);
    });

    expect(tracker.take({ threadKey: "env-b:t1", startedAt: 4_700, durationMs: 1_000 })).toEqual([
      { atMs: -3_200, text: "still selected" },
      { atMs: 302, text: "new env text" },
    ]);
  });
});
