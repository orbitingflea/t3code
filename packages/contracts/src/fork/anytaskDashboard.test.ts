import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { AnytaskSnapshot, AnytaskTaskId, rollupAnytaskThreadStatuses } from "./anytaskDashboard.ts";

describe("anytaskDashboard contracts", () => {
  it("accepts canonical anytask IDs and rejects traversal or flag-like IDs", () => {
    const decodeId = Schema.decodeUnknownSync(AnytaskTaskId);
    expect(decodeId("t-1")).toBe("t-1");
    expect(decodeId("t-42")).toBe("t-42");

    for (const invalid of ["", "t-0", "t-01", "t--1", "--help", "../t-1", "t-1;ls", "1"]) {
      expect(() => decodeId(invalid)).toThrow();
    }
  });

  it("defaults omitted legacy fields when decoding board snapshots", () => {
    const decodeSnapshot = Schema.decodeUnknownSync(AnytaskSnapshot);
    const legacyServerSnapshot = decodeSnapshot({
      status: "ready",
      tasks: [
        {
          id: "t-8",
          title: "Legacy server task",
          state: "todo",
          projects: [],
          threadKey: null,
          status: null,
          ask: null,
          createdAt: "2026-11-29T10:00:00.000000Z",
          updatedAt: "2026-11-29T10:05:00.000000Z",
          hasBody: false,
        },
      ],
      totalDoneCount: 0,
      message: null,
    });
    expect(legacyServerSnapshot.tasks[0]?.overview).toBeNull();
    expect(legacyServerSnapshot.threadRollup).toBeNull();
  });

  it("rolls up bound thread statuses in blocked > in_progress > todo > done order", () => {
    const rollup = rollupAnytaskThreadStatuses([
      { state: "done", threadKey: "thread-blocked" },
      { state: "in_progress", threadKey: "thread-blocked" },
      { state: "blocked", threadKey: "thread-blocked" },
      { state: "todo", threadKey: "thread-blocked" },
      { state: "done", threadKey: "thread-progress" },
      { state: "in_progress", threadKey: "thread-progress" },
      { state: "todo", threadKey: "thread-progress" },
      { state: "done", threadKey: "thread-todo-and-done" },
      { state: "todo", threadKey: "thread-todo-and-done" },
      { state: "done", threadKey: "thread-done" },
      { state: "done", threadKey: "thread-done" },
      { state: "blocked", threadKey: null },
      { state: "in_progress", threadKey: "" },
      { state: "done", threadKey: "toString" },
    ]);

    expect(rollup).toEqual({
      "thread-blocked": "blocked",
      "thread-done": "done",
      "thread-progress": "in_progress",
      "thread-todo-and-done": "todo",
      toString: "done",
    });
  });
});
