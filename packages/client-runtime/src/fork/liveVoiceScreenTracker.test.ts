import type { LiveVoiceScreen } from "@t3tools/shared/fork/liveVoiceScreen";
import { describe, expect, it } from "vite-plus/test";

import { LiveVoiceScreenTracker } from "./liveVoiceScreenTracker.ts";

const latest = (visibleText: string): LiveVoiceScreen => ({ shows: "latest", visibleText });
const earlier = (visibleText: string): LiveVoiceScreen => ({ shows: "earlier", visibleText });

/** Records one look per second from `startedAt`. */
function speak(
  tracker: LiveVoiceScreenTracker,
  startedAt: number,
  looks: ReadonlyArray<LiveVoiceScreen>,
) {
  looks.forEach((look, index) => tracker.record(look, startedAt + 300 + index * 1_000));
  return tracker.take({ startedAt, durationMs: looks.length * 1_000 });
}

describe("LiveVoiceScreenTracker", () => {
  it("keeps where the user stopped and not what they scrolled past", () => {
    expect(
      speak(new LiveVoiceScreenTracker(), 10_000, [
        latest("end"),
        latest("end"),
        earlier("passed"),
        earlier("plan"),
        earlier("plan"),
        { shows: "nothing" },
      ]),
    ).toEqual([
      { atMs: 0, shows: "latest", from: "end" },
      { atMs: 3_300, shows: "earlier", from: "plan" },
      { atMs: 5_300, shows: "nothing" },
    ]);
  });

  it("gives only the first and last view while the chat follows a reply", () => {
    const views = speak(
      new LiveVoiceScreenTracker(),
      0,
      ["a", "b", "b", "c", "c", "d"].map((text) => latest(`reply ${text}`)),
    );
    expect(views.map(({ from }) => from)).toEqual(["reply a", "reply d"]);
  });

  it("starts each speech from the view that was already there", () => {
    const tracker = new LiveVoiceScreenTracker();
    speak(tracker, 0, [earlier("old"), earlier("old"), earlier("plan")]);
    expect(tracker.take({ startedAt: 60_000, durationMs: 1_000 })).toEqual([
      { atMs: 0, shows: "earlier", from: "plan" },
    ]);
    tracker.clear();
    expect(tracker.take({ startedAt: 90_000, durationMs: 1_000 })).toEqual([]);
  });

  it("leaves what was shown after a speech to the next one", () => {
    const tracker = new LiveVoiceScreenTracker();
    tracker.record(latest("end"), 300);
    tracker.record(earlier("plan"), 4_000);
    tracker.record(earlier("notes"), 7_000);
    expect(tracker.take({ startedAt: 0, durationMs: 3_000 })).toEqual([
      { atMs: 0, shows: "latest", from: "end" },
    ]);
    expect(tracker.take({ startedAt: 3_000, durationMs: 5_000 })).toEqual([
      { atMs: 0, shows: "earlier", from: "plan" },
      { atMs: 4_000, shows: "earlier", from: "notes" },
    ]);
  });

  it("stays small however long the user speaks and however much is on screen", () => {
    const words = Array.from({ length: 400 }, (_, index) => `word${index}`).join(" \n ");
    const views = speak(
      new LiveVoiceScreenTracker(),
      0,
      Array.from({ length: 600 }, (_, index) => earlier(`${index >> 1} ${words}`)),
    );
    expect(views).toHaveLength(8);
    expect(views[0]!.from).toMatch(/^0 word0 word1/);
    expect(views.at(-1)!.from).toMatch(/^299 word0/);
    expect(views.at(-1)!.to).toMatch(/word398 word399$/);
    expect(JSON.stringify(views).length).toBeLessThan(2_000);
  });
});
