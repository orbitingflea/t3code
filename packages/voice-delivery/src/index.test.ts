import { expect, it } from "@effect/vitest";

import {
  type Clip,
  clipFailed,
  clipResumed,
  clipRetried,
  clipTranscribed,
  type EarlierRun,
  joinVerdicts,
  startVerdict,
  unsentRuns,
} from "./index.ts";

function sequences<Item>(items: ReadonlyArray<Item>, length: number): Array<ReadonlyArray<Item>> {
  if (length === 0) return [[]];
  return sequences(items, length - 1).flatMap((rest) => items.map((item) => [...rest, item]));
}

it("ends a recording as its newest attempt ended, on any clock", () => {
  const wrong: Array<string> = [];
  for (const acts of sequences(
    ["succeed", "fail", "fail-first", "give-up", "retry", "resume"],
    5,
  )) {
    for (const tick of [-1, 0, 1]) {
      const first = 100;
      let clip: Clip = { status: "pending", at: first };
      let state: "pending" | "failed" | "completed" = "pending";
      let attempt = first;
      let gaveUp = 0;
      for (const [index, act] of acts.entries()) {
        const now = first + tick * index;
        const before = clip.at;
        if (act === "succeed") {
          clip = clipTranscribed(clip, now);
          state = "completed";
        } else if (act === "retry") {
          clip = clipRetried(clip, now);
          if (state !== "completed") {
            state = "pending";
            if (clip.at <= attempt) wrong.push(`${acts.join()}: retry reused an attempt`);
            attempt = clip.at;
          }
        } else if (act === "resume") {
          clip = clipResumed(clip, now, now);
          if ((state === "failed" || state === "pending") && before < now) {
            state = "pending";
            if (clip.at < now) wrong.push(`${acts.join()}: one resume may retry twice`);
            attempt = clip.at;
          }
        } else if (act === "give-up") {
          // The start could not store that it gave up.
          gaveUp = attempt;
        } else {
          const failed = act === "fail" ? attempt : first;
          clip = clipFailed(clip, failed, now);
          if (state === "pending" && failed === attempt) state = "failed";
        }
        const verdict =
          state === "completed"
            ? "ready"
            : state === "pending" && gaveUp < attempt
              ? "waits"
              : "fails";
        if (
          clip.at < before ||
          clip.status !== state ||
          startVerdict([{ clip, from: gaveUp + 1 }]) !== verdict
        ) {
          wrong.push(`${acts.slice(0, index + 1).join()} at ${tick}`);
        }
      }
    }
  }
  expect(wrong).toEqual([]);
});

it("starts missing clips on retry and resume without repeating resume", () => {
  const missing: Clip = { status: "missing", at: 0 };
  expect(clipRetried(missing, 0)).toEqual({ status: "pending", at: 1 });
  expect(clipRetried(missing, 500)).toEqual({ status: "pending", at: 500 });
  const resumedAtZero = clipResumed(missing, 0, 0);
  expect(resumedAtZero).toEqual({ status: "pending", at: 0 });
  expect(clipResumed(resumedAtZero, 0, 50)).toEqual(resumedAtZero);
  const resumedLater = clipResumed(missing, 200, 250);
  expect(resumedLater).toEqual({ status: "pending", at: 250 });
  expect(clipResumed(resumedLater, 200, 300)).toEqual(resumedLater);
});

it("starts only when every needed recording is ready", () => {
  for (const statuses of sequences(["missing", "pending", "completed", "failed"] as const, 3)) {
    expect(startVerdict(statuses.map((status) => ({ clip: { status, at: 0 }, from: 0 })))).toBe(
      statuses.includes("pending")
        ? "waits"
        : statuses.every((status) => status === "completed")
          ? "ready"
          : "fails",
    );
  }
  expect(startVerdict([])).toBe("ready");
});

it("lets no waiting or failed recording start a cancelled turn", () => {
  for (const verdicts of sequences(["ready", "fails", "waits", "cancelled"] as const, 3)) {
    const expected = (["cancelled", "waits", "fails"] as const).find((verdict) =>
      verdicts.includes(verdict),
    );
    expect(joinVerdicts(verdicts)).toBe(expected ?? "ready");
  }
});

const untouched = { command: false, here: false, covered: false, took: false, tookLast: false };

it.each([
  {
    way: "session" as const,
    unsent: {
      missed: { ...untouched, here: true, outcome: "unanswered" },
      dropped: { ...untouched, here: true, outcome: "dropped" },
    },
    sends: {
      answered: { ...untouched, here: true, took: true, tookLast: true, outcome: "answered" },
      interrupted: { ...untouched, here: true, took: true, tookLast: true, outcome: "unanswered" },
      moved: { ...untouched, took: true, outcome: "unanswered" },
    },
    others: {
      command: {
        ...untouched,
        here: true,
        command: true,
        took: true,
        tookLast: true,
        outcome: "answered",
      },
      queued: { ...untouched, here: true, outcome: "other" },
      elsewhere: { ...untouched, outcome: "answered" },
    },
  },
  {
    way: "handoff" as const,
    unsent: { unanswered: { ...untouched, covered: true, outcome: "unanswered" } },
    sends: { answered: { ...untouched, covered: true, outcome: "answered" } },
    others: {
      own: { ...untouched, covered: true, here: true, outcome: "unanswered" },
      command: { ...untouched, covered: true, command: true, outcome: "answered" },
      uncovered: { ...untouched, outcome: "answered" },
      queued: { ...untouched, covered: true, outcome: "other" },
    },
  },
] satisfies ReadonlyArray<{
  way: "session" | "handoff";
  unsent: Record<string, EarlierRun>;
  sends: Record<string, EarlierRun>;
  others: Record<string, EarlierRun>;
}>)(
  "sends each missed message with the next prompt that arrives, by $way",
  ({ way, unsent, sends, others }) => {
    const kinds = new Map<string, EarlierRun>(
      Object.entries({ ...unsent, ...sends, ...others } as Record<string, EarlierRun>),
    );
    const wrong: Array<string> = [];
    for (const names of sequences([...kinds.keys()], 5)) {
      let waiting: Array<number> = [];
      for (const [index, name] of names.entries()) {
        if (name in unsent) waiting.push(index);
        else if (name in sends) waiting = [];
      }
      const runs = names.map((name, index) => ({ ...kinds.get(name)!, index })).toReversed();
      const found = unsentRuns(runs, way).map(({ index }) => index);
      if (found.toReversed().join() !== waiting.join()) wrong.push(names.join());
    }
    expect(wrong).toEqual([]);
  },
);
