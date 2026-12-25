import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  ANYTASK_WS_METHODS,
  AnytaskGetBoardInput,
  AnytaskReadTaskInput,
  AnytaskSnapshot,
  AnytaskTaskId,
  AnytaskTaskReadResult,
  rollupAnytaskThreadStatuses,
} from "./anytaskDashboard.ts";

describe("anytaskDashboard contracts", () => {
  it("accepts canonical anytask IDs and rejects traversal or flag-like IDs", () => {
    const decodeId = Schema.decodeUnknownSync(AnytaskTaskId);
    expect(decodeId("t-1")).toBe("t-1");
    expect(decodeId("t-42")).toBe("t-42");

    for (const invalid of ["", "t-0", "t-01", "t--1", "--help", "../t-1", "t-1;ls", "1"]) {
      expect(() => decodeId(invalid)).toThrow();
    }
  });

  it("decodes board snapshots and on-demand task details", () => {
    const decodeSnapshot = Schema.decodeUnknownSync(AnytaskSnapshot);
    const snapshot = decodeSnapshot({
      status: "ready",
      tasks: [
        {
          id: "t-7",
          title: "Wire Dashboard tab",
          overview: "Adds the Taskboard tab so agents see host tasks.",
          state: "in_progress",
          projects: ["t3code"],
          threadKey: null,
          status: "Testing RPCs",
          ask: null,
          createdAt: "2026-11-29T10:00:00.000000Z",
          updatedAt: "2026-11-29T10:05:00.000000Z",
          hasBody: true,
        },
      ],
      totalDoneCount: 12,
      threadRollup: { "thread-1": "in_progress" },
      message: null,
    });
    expect(snapshot.tasks).toHaveLength(1);
    expect(snapshot.tasks[0]?.overview).toBe("Adds the Taskboard tab so agents see host tasks.");
    expect(snapshot.totalDoneCount).toBe(12);
    expect(snapshot.threadRollup).toEqual({ "thread-1": "in_progress" });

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

    const activeOnlyFallback = decodeSnapshot({
      status: "ready",
      tasks: [],
      totalDoneCount: null,
      message: "Showing active tasks only.",
    });
    expect(activeOnlyFallback.totalDoneCount).toBeNull();

    const unchangedRollup = decodeSnapshot({
      status: "ready",
      tasks: [],
      totalDoneCount: null,
      threadRollup: null,
      rollupVersion: "0123456789abcdef",
      unchanged: true,
      message: null,
    });
    expect(unchangedRollup.unchanged).toBe(true);
    expect(unchangedRollup.rollupVersion).toBe("0123456789abcdef");

    const decodeBoardInput = Schema.decodeUnknownSync(AnytaskGetBoardInput);
    expect(decodeBoardInput({})).toEqual({});
    expect(decodeBoardInput({ rollupOnly: true, knownRollupVersion: "0123456789abcdef" })).toEqual({
      rollupOnly: true,
      knownRollupVersion: "0123456789abcdef",
    });

    const decodeInput = Schema.decodeUnknownSync(AnytaskReadTaskInput);
    expect(decodeInput({ id: "t-7" })).toEqual({ id: "t-7" });

    const decodeDetail = Schema.decodeUnknownSync(AnytaskTaskReadResult);
    expect(
      decodeDetail({
        status: "ok",
        detail: {
          id: "t-7",
          updatedAt: "2026-11-29T10:05:00.000000Z",
          body: "See `/home/user/notes.md`.",
        },
        message: null,
      }),
    ).toMatchObject({ status: "ok", detail: { id: "t-7" } });

    expect(ANYTASK_WS_METHODS).toEqual({
      getBoard: "fork.anytask.getBoard",
      readTask: "fork.anytask.readTask",
    });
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
