import {
  AVAILABLE_CONNECTION_STATE,
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import {
  ANYTASK_WS_METHODS,
  type AnytaskSnapshot,
  type AnytaskSummary,
  type AnytaskTaskReadResult,
} from "@t3tools/contracts/fork/anytaskDashboard";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";

const runtimeMock = vi.hoisted(() => ({
  getBoardCalls: 0,
  getBoardInputs: [] as Array<Record<string, unknown>>,
  readTaskCalls: 0,
  boardError: null as Error | null,
  boardGate: null as Deferred.Deferred<void> | null,
  readTaskGate: null as Deferred.Deferred<void> | null,
  taskReadResult: {
    status: "ok",
    detail: {
      id: "t-1",
      updatedAt: "2026-11-29T12:00:00.000000Z",
      body: "Detailed body",
    },
    message: null,
  } as AnytaskTaskReadResult,
  snapshot: {
    status: "ready",
    tasks: [
      {
        id: "t-1",
        title: "Expanded task",
        overview: null,
        state: "in_progress",
        projects: ["t3code"],
        threadKey: null,
        status: "Working",
        ask: null,
        createdAt: "2026-11-29T10:00:00.000000Z",
        updatedAt: "2026-11-29T12:00:00.000000Z",
        hasBody: true,
      },
    ],
    totalDoneCount: 0,
    threadRollup: {},
    message: null,
  } as AnytaskSnapshot,
}));

vi.mock(import("../../connection/runtime"), () => {
  const layer = Layer.effect(
    EnvironmentRegistry.EnvironmentRegistry,
    Effect.gen(function* () {
      const target = new PrimaryConnectionTarget({
        environmentId: EnvironmentId.make("env-anytask-test"),
        label: "Test environment",
        httpBaseUrl: "https://anytask.example.test",
        wsBaseUrl: "wss://anytask.example.test",
      });
      const state = yield* SubscriptionRef.make<SupervisorConnectionState>({
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        network: "online",
        phase: "connected",
        attempt: 1,
        generation: 1,
      });
      const rpcSession = {
        client: {
          [ANYTASK_WS_METHODS.getBoard]: (input: Record<string, unknown>) =>
            Effect.gen(function* () {
              runtimeMock.getBoardCalls += 1;
              runtimeMock.getBoardInputs.push(input);
              if (runtimeMock.boardGate !== null) {
                yield* Deferred.await(runtimeMock.boardGate);
              }
              if (runtimeMock.boardError !== null) {
                return yield* Effect.fail(runtimeMock.boardError);
              }
              return runtimeMock.snapshot;
            }),
          [ANYTASK_WS_METHODS.readTask]: () =>
            Effect.gen(function* () {
              runtimeMock.readTaskCalls += 1;
              if (runtimeMock.readTaskGate !== null) {
                yield* Deferred.await(runtimeMock.readTaskGate);
              }
              return runtimeMock.taskReadResult;
            }),
        },
      };
      const session = yield* SubscriptionRef.make(Option.some(rpcSession));
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target,
        state,
        session:
          session as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"]["session"],
        prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
        _environmentId,
        effect,
      ) => Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
        _environmentId,
        stream,
      ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      return EnvironmentRegistry.EnvironmentRegistry.of({
        run,
        followStream,
        stateChanges: () => SubscriptionRef.changes(state),
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
    }),
  );
  return {
    connectionAtomRuntime: Atom.runtime(layer),
  } as unknown as typeof import("../../connection/runtime");
});

import {
  ANYTASK_MOBILE_POLL_INTERVAL_MS,
  ANYTASK_ROLLUP_ONLY_INPUT,
  createAnytaskBoardAtoms,
} from "@t3tools/client-runtime/fork/anytask-thread-status";

import { connectionAtomRuntime } from "../../connection/runtime";
import {
  anytaskBoardAtom,
  anytaskTaskDetailAtom,
  anytaskThreadRollupAtom,
  BOARD_POLL_INTERVAL_MS,
  computeRowEndIndex,
  DONE_DISPLAY_LIMIT,
  EMPTY_ANYTASK_INPUT,
  formatRelativeAge,
  groupAnytaskSections,
  taskIdentityKey,
  UNAVAILABLE_POLL_INTERVAL_MS,
  useTaskboardUiStore,
} from "./anytaskState";

function makeSummary(overrides: Partial<AnytaskSummary> = {}): AnytaskSummary {
  return {
    id: "t-1",
    title: "Task",
    overview: null,
    state: "todo",
    projects: [],
    threadKey: null,
    status: null,
    ask: null,
    createdAt: "2026-11-29T10:00:00.000000Z",
    updatedAt: "2026-11-29T12:00:00.000000Z",
    hasBody: false,
    ...overrides,
  };
}

describe("anytaskState helpers", () => {
  it("groups tasks preserving server order and caps done to latest 10", () => {
    const tasks: Array<AnytaskSummary> = [
      makeSummary({ id: "t-1", state: "todo", title: "Todo item" }),
      makeSummary({ id: "t-2", state: "blocked", title: "Blocked item", ask: "Decide X?" }),
      makeSummary({ id: "t-3", state: "in_progress", title: "Active item" }),
      ...Array.from({ length: 14 }, (_, idx) => {
        const reverseIdx = 13 - idx;
        return makeSummary({
          id: `t-${reverseIdx + 10}`,
          state: "done",
          title: `Done ${reverseIdx + 1}`,
          projects: reverseIdx < 11 ? ["alpha"] : ["beta"],
          updatedAt: `2026-11-29T${String(reverseIdx).padStart(2, "0")}:00:00.000000Z`,
        });
      }),
    ];

    const grouped = groupAnytaskSections(tasks, 42);
    expect(grouped.map((section) => section.state)).toEqual([
      "blocked",
      "in_progress",
      "todo",
      "done",
    ]);
    const doneAll = grouped.find((section) => section.state === "done")!;
    expect(doneAll.items).toHaveLength(DONE_DISPLAY_LIMIT);
    expect(doneAll.totalCount).toBe(42);
    expect(doneAll.items[0]?.id).toBe("t-23");

    const omittedDone = groupAnytaskSections(
      [makeSummary({ id: "t-1", state: "todo", title: "Active only" })],
      null,
    );
    expect(omittedDone.find((section) => section.state === "done")?.totalCount).toBe(0);
  });

  it("isolates Taskboard UI state per environment and keeps at most one open task", () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const task1Key = taskIdentityKey(makeSummary({ id: "t-1" }));
    const task2Key = taskIdentityKey(makeSummary({ id: "t-2" }));
    const task3Key = taskIdentityKey(makeSummary({ id: "t-3" }));
    const reusedTask1Key = taskIdentityKey(
      makeSummary({ id: "t-1", createdAt: "2026-11-30T10:00:00.000000Z" }),
    );
    expect(reusedTask1Key).not.toBe(task1Key);
    useTaskboardUiStore.setState({
      expandedTaskKeyByEnv: {},
      detailsExpandedTaskKeysByEnv: {},
      sectionOpenByEnv: {},
    });

    const store = useTaskboardUiStore.getState();
    store.toggleTaskExpanded(envA, task1Key);
    store.toggleTaskDetailsExpanded(envA, task1Key);
    store.toggleSectionOpen(envA, "done");

    const after = useTaskboardUiStore.getState();
    expect(after.expandedTaskKeyByEnv[envA]).toBe(task1Key);
    expect(after.expandedTaskKeyByEnv[envB]).toBeUndefined();
    expect(after.detailsExpandedTaskKeysByEnv[envA]).toEqual({ [task1Key]: true });
    expect(after.sectionOpenByEnv[envA]?.done).toBe(true);
    expect(after.sectionOpenByEnv[envB]).toBeUndefined();

    // Opening another task replaces the open one and resets Details.
    after.toggleTaskExpanded(envA, task2Key);
    expect(useTaskboardUiStore.getState().expandedTaskKeyByEnv[envA]).toBe(task2Key);
    expect(useTaskboardUiStore.getState().detailsExpandedTaskKeysByEnv[envA]).toEqual({});

    after.toggleTaskDetailsExpanded(envA, task2Key);
    after.toggleTaskExpanded(envA, task2Key);
    expect(useTaskboardUiStore.getState().expandedTaskKeyByEnv[envA]).toBeNull();
    expect(useTaskboardUiStore.getState().detailsExpandedTaskKeysByEnv[envA]).toEqual({});

    after.toggleTaskExpanded(envA, task3Key);
    after.toggleTaskDetailsExpanded(envA, task3Key);
    after.collapseTask(envA);
    expect(useTaskboardUiStore.getState().expandedTaskKeyByEnv[envA]).toBeNull();
    expect(useTaskboardUiStore.getState().detailsExpandedTaskKeysByEnv[envA]).toEqual({});
  });

  it("finds the last pill on the selected pill's wrapped row", () => {
    // Container 100 wide with gap 10: rows are [40, 40] [30, 50] [90] [20].
    const widths = [40, 40, 30, 50, 90, 20];
    expect(computeRowEndIndex(widths, 10, 100, 0)).toBe(1);
    expect(computeRowEndIndex(widths, 10, 100, 1)).toBe(1);
    expect(computeRowEndIndex(widths, 10, 100, 2)).toBe(3);
    expect(computeRowEndIndex(widths, 10, 100, 4)).toBe(4);
    expect(computeRowEndIndex(widths, 10, 100, 5)).toBe(5);
    // A pill wider than the container still takes a row of its own.
    expect(computeRowEndIndex([30, 140, 30], 10, 100, 1)).toBe(1);
    // Tiny float drift stays on the row, while a wider overshoot wraps cleanly.
    expect(computeRowEndIndex([45, 45.04], 10, 100, 0)).toBe(1);
    expect(computeRowEndIndex([45, 45.3], 10, 100, 0)).toBe(0);
  });

  it("formats relative ages concisely", () => {
    const now = Date.parse("2026-11-29T12:00:00.000Z");
    expect(formatRelativeAge("2026-11-29T11:59:45.000Z", now)).toBe("just now");
    expect(formatRelativeAge("2026-11-29T11:45:00.000Z", now)).toBe("15m ago");
    expect(formatRelativeAge("2026-11-29T09:00:00.000Z", now)).toBe("3h ago");
    expect(formatRelativeAge("2026-11-24T12:00:00.000Z", now)).toBe("5d ago");
  });

  it("waits for slow requests to settle before polling and stops polling immediately on unmount", async () => {
    const testEnvId = EnvironmentId.make("env-anytask-test");
    runtimeMock.getBoardCalls = 0;
    runtimeMock.readTaskCalls = 0;
    runtimeMock.boardGate = Deferred.makeUnsafe<void>();
    vi.useFakeTimers();
    const registry = AtomRegistry.make();
    try {
      const unmountBoard = registry.mount(
        anytaskBoardAtom({ environmentId: testEnvId, input: EMPTY_ANYTASK_INPUT }),
      );

      await vi.advanceTimersByTimeAsync(BOARD_POLL_INTERVAL_MS * 2 + 2_000);
      expect(runtimeMock.getBoardCalls).toBe(1);

      const gate = runtimeMock.boardGate;
      runtimeMock.boardGate = null;
      Deferred.doneUnsafe(gate, Exit.void);
      await vi.advanceTimersByTimeAsync(50);
      expect(runtimeMock.getBoardCalls).toBe(1);

      const unmountDetail = registry.mount(
        anytaskTaskDetailAtom({ environmentId: testEnvId, input: { id: "t-1" } }),
      );
      await vi.advanceTimersByTimeAsync(50);
      expect(runtimeMock.readTaskCalls).toBe(1);

      await vi.advanceTimersByTimeAsync(BOARD_POLL_INTERVAL_MS);
      expect(runtimeMock.getBoardCalls).toBe(2);
      expect(runtimeMock.readTaskCalls).toBe(1);

      unmountDetail();
      unmountBoard();

      await vi.advanceTimersByTimeAsync(BOARD_POLL_INTERVAL_MS * 4);
      expect(runtimeMock.getBoardCalls).toBe(2);
    } finally {
      runtimeMock.boardGate = null;
      registry.dispose();
      vi.useRealTimers();
    }
  });

  it("backs off polling to 30 seconds while unavailable and resumes 5-second polling on recovery", async () => {
    const testEnvId = EnvironmentId.make("env-anytask-test");
    const originalSnapshot = runtimeMock.snapshot;
    runtimeMock.getBoardCalls = 0;
    runtimeMock.snapshot = {
      status: "unavailable",
      tasks: [],
      totalDoneCount: 0,
      threadRollup: null,
      message: "Install anytask",
    };
    vi.useFakeTimers();
    const registry = AtomRegistry.make();
    try {
      const unmountBoard = registry.mount(
        anytaskBoardAtom({ environmentId: testEnvId, input: EMPTY_ANYTASK_INPUT }),
      );
      await vi.advanceTimersByTimeAsync(50);
      expect(runtimeMock.getBoardCalls).toBe(1);

      await vi.advanceTimersByTimeAsync(BOARD_POLL_INTERVAL_MS * 2);
      expect(runtimeMock.getBoardCalls).toBe(1);

      runtimeMock.snapshot = originalSnapshot;
      await vi.advanceTimersByTimeAsync(UNAVAILABLE_POLL_INTERVAL_MS - BOARD_POLL_INTERVAL_MS * 2);
      expect(runtimeMock.getBoardCalls).toBe(2);

      await vi.advanceTimersByTimeAsync(BOARD_POLL_INTERVAL_MS);
      expect(runtimeMock.getBoardCalls).toBe(3);

      unmountBoard();
    } finally {
      runtimeMock.snapshot = originalSnapshot;
      registry.dispose();
      vi.useRealTimers();
    }
  });

  it("refreshes task detail only when the same task identity updates, not when an ID is reused", async () => {
    const testEnvId = EnvironmentId.make("env-anytask-test");
    const originalSnapshot = runtimeMock.snapshot;
    runtimeMock.getBoardCalls = 0;
    runtimeMock.readTaskCalls = 0;
    vi.useFakeTimers();
    const registry = AtomRegistry.make();
    try {
      const unmountBoard = registry.mount(
        anytaskBoardAtom({ environmentId: testEnvId, input: EMPTY_ANYTASK_INPUT }),
      );
      await vi.advanceTimersByTimeAsync(50);

      const unmountDetail = registry.mount(
        anytaskTaskDetailAtom({
          environmentId: testEnvId,
          input: { id: "t-1" },
          createdAt: "2026-11-29T10:00:00.000000Z",
        }),
      );
      await vi.advanceTimersByTimeAsync(50);
      expect(runtimeMock.readTaskCalls).toBe(1);

      // Same task identity updates -> detail refreshes.
      runtimeMock.snapshot = {
        ...originalSnapshot,
        tasks: [
          {
            ...originalSnapshot.tasks[0]!,
            updatedAt: "2026-11-29T12:05:00.000000Z",
          },
        ],
      };
      await vi.advanceTimersByTimeAsync(BOARD_POLL_INTERVAL_MS);
      expect(runtimeMock.readTaskCalls).toBe(2);

      // Reused ID with a new createdAt -> mounted detail for old task does not fetch replacement body.
      runtimeMock.snapshot = {
        ...originalSnapshot,
        tasks: [
          {
            ...originalSnapshot.tasks[0]!,
            createdAt: "2026-11-30T10:00:00.000000Z",
            updatedAt: "2026-11-30T10:00:00.000000Z",
          },
        ],
      };
      await vi.advanceTimersByTimeAsync(BOARD_POLL_INTERVAL_MS);
      expect(runtimeMock.readTaskCalls).toBe(2);

      unmountDetail();
      unmountBoard();
    } finally {
      runtimeMock.snapshot = originalSnapshot;
      registry.dispose();
      vi.useRealTimers();
    }
  });

  it("retains cached board and task detail across unmount/remount while stopping polling while unmounted", async () => {
    const testEnvId = EnvironmentId.make("env-anytask-remount-test");
    const originalSnapshot = runtimeMock.snapshot;
    const originalTaskReadResult = runtimeMock.taskReadResult;
    runtimeMock.getBoardCalls = 0;
    runtimeMock.readTaskCalls = 0;
    runtimeMock.boardGate = null;
    runtimeMock.readTaskGate = null;
    vi.useFakeTimers();
    const registry = AtomRegistry.make();
    const boardAtom = anytaskBoardAtom({ environmentId: testEnvId, input: EMPTY_ANYTASK_INPUT });
    const detailAtom = anytaskTaskDetailAtom({
      environmentId: testEnvId,
      input: { id: "t-1" },
      createdAt: "2026-11-29T10:00:00.000000Z",
    });
    try {
      const unmountBoard = registry.mount(boardAtom);
      const unmountDetail = registry.mount(detailAtom);
      await vi.advanceTimersByTimeAsync(50);

      expect(runtimeMock.getBoardCalls).toBe(1);
      expect(runtimeMock.readTaskCalls).toBe(1);
      expect(AsyncResult.getOrElse(registry.get(boardAtom), () => null)?.tasks[0]?.title).toBe(
        "Expanded task",
      );
      expect(AsyncResult.getOrElse(registry.get(detailAtom), () => null)?.detail?.body).toBe(
        "Detailed body",
      );

      unmountDetail();
      unmountBoard();

      await vi.advanceTimersByTimeAsync(BOARD_POLL_INTERVAL_MS * 4);
      expect(runtimeMock.getBoardCalls).toBe(1);
      expect(runtimeMock.readTaskCalls).toBe(1);

      // Gate the background revalidation on remount to verify cached board and detail stay visible.
      const remountGate = Deferred.makeUnsafe<void>();
      runtimeMock.boardGate = remountGate;
      runtimeMock.snapshot = {
        ...originalSnapshot,
        tasks: [
          {
            ...originalSnapshot.tasks[0]!,
            title: "Refreshed title",
          },
        ],
      };

      const remountBoard = registry.mount(boardAtom);
      const remountDetail = registry.mount(detailAtom);

      const immediateBoard = registry.get(boardAtom);
      const immediateDetail = registry.get(detailAtom);
      expect(immediateBoard._tag).toBe("Success");
      expect(AsyncResult.getOrElse(immediateBoard, () => null)?.tasks[0]?.title).toBe(
        "Expanded task",
      );
      expect(immediateDetail._tag).toBe("Success");
      expect(AsyncResult.getOrElse(immediateDetail, () => null)?.detail?.body).toBe(
        "Detailed body",
      );

      await vi.advanceTimersByTimeAsync(50);
      expect(runtimeMock.getBoardCalls).toBe(2);
      expect(runtimeMock.readTaskCalls).toBe(1);
      const pendingBoard = registry.get(boardAtom);
      expect(pendingBoard._tag).toBe("Success");
      expect(pendingBoard.waiting).toBe(true);
      expect(AsyncResult.getOrElse(pendingBoard, () => null)?.tasks[0]?.title).toBe(
        "Expanded task",
      );

      runtimeMock.boardGate = null;
      Deferred.doneUnsafe(remountGate, Exit.void);
      await vi.advanceTimersByTimeAsync(50);

      const settledBoard = registry.get(boardAtom);
      expect(settledBoard._tag).toBe("Success");
      expect(settledBoard.waiting).toBe(false);
      expect(AsyncResult.getOrElse(settledBoard, () => null)?.tasks[0]?.title).toBe(
        "Refreshed title",
      );
      expect(runtimeMock.readTaskCalls).toBe(1);

      remountDetail();
      remountBoard();
    } finally {
      runtimeMock.boardGate = null;
      runtimeMock.readTaskGate = null;
      runtimeMock.snapshot = originalSnapshot;
      runtimeMock.taskReadResult = originalTaskReadResult;
      registry.dispose();
      vi.useRealTimers();
    }
  });

  it("refreshes cached task detail when updated while unmounted and isolates cache on reused task IDs", async () => {
    const testEnvId = EnvironmentId.make("env-anytask-detail-update-test");
    const originalSnapshot = runtimeMock.snapshot;
    const originalTaskReadResult = runtimeMock.taskReadResult;
    runtimeMock.getBoardCalls = 0;
    runtimeMock.readTaskCalls = 0;
    runtimeMock.boardGate = null;
    runtimeMock.readTaskGate = null;
    vi.useFakeTimers();
    const registry = AtomRegistry.make();
    const boardAtom = anytaskBoardAtom({ environmentId: testEnvId, input: EMPTY_ANYTASK_INPUT });
    const firstDetailAtom = anytaskTaskDetailAtom({
      environmentId: testEnvId,
      input: { id: "t-1" },
      createdAt: "2026-11-29T10:00:00.000000Z",
    });
    const reusedDetailAtom = anytaskTaskDetailAtom({
      environmentId: testEnvId,
      input: { id: "t-1" },
      createdAt: "2026-11-30T10:00:00.000000Z",
    });
    try {
      const unmountBoard = registry.mount(boardAtom);
      const unmountDetail = registry.mount(firstDetailAtom);
      await vi.advanceTimersByTimeAsync(50);
      expect(runtimeMock.readTaskCalls).toBe(1);
      expect(AsyncResult.getOrElse(registry.get(firstDetailAtom), () => null)?.detail?.body).toBe(
        "Detailed body",
      );

      // Detail unmounts while board stays mounted and polls an update for the same task.
      unmountDetail();
      await vi.advanceTimersByTimeAsync(50);
      runtimeMock.snapshot = {
        ...originalSnapshot,
        tasks: [
          {
            ...originalSnapshot.tasks[0]!,
            updatedAt: "2026-11-29T12:05:00.000000Z",
          },
        ],
      };
      runtimeMock.taskReadResult = {
        status: "ok",
        detail: {
          id: "t-1",
          updatedAt: "2026-11-29T12:05:00.000000Z",
          body: "Updated while detail unmounted",
        },
        message: null,
      };
      await vi.advanceTimersByTimeAsync(BOARD_POLL_INTERVAL_MS);
      expect(runtimeMock.readTaskCalls).toBe(1);

      // Remounting detail keeps the previous body visible while refreshing to the new body.
      const detailGate = Deferred.makeUnsafe<void>();
      runtimeMock.readTaskGate = detailGate;
      const remountDetail = registry.mount(firstDetailAtom);
      const refreshingDetail = registry.get(firstDetailAtom);
      expect(refreshingDetail._tag).toBe("Success");
      expect(AsyncResult.getOrElse(refreshingDetail, () => null)?.detail?.body).toBe(
        "Detailed body",
      );
      expect(runtimeMock.readTaskCalls).toBe(2);

      runtimeMock.readTaskGate = null;
      Deferred.doneUnsafe(detailGate, Exit.void);
      await vi.advanceTimersByTimeAsync(50);
      expect(AsyncResult.getOrElse(registry.get(firstDetailAtom), () => null)?.detail?.body).toBe(
        "Updated while detail unmounted",
      );

      // Both board and detail unmount, task updates on server, then both remount.
      remountDetail();
      unmountBoard();
      await vi.advanceTimersByTimeAsync(50);
      runtimeMock.snapshot = {
        ...originalSnapshot,
        tasks: [
          {
            ...originalSnapshot.tasks[0]!,
            updatedAt: "2026-11-29T12:10:00.000000Z",
          },
        ],
      };
      runtimeMock.taskReadResult = {
        status: "ok",
        detail: {
          id: "t-1",
          updatedAt: "2026-11-29T12:10:00.000000Z",
          body: "Updated while tab unmounted",
        },
        message: null,
      };

      const remountBoard2 = registry.mount(boardAtom);
      const remountDetail2 = registry.mount(firstDetailAtom);
      expect(AsyncResult.getOrElse(registry.get(firstDetailAtom), () => null)?.detail?.body).toBe(
        "Updated while detail unmounted",
      );
      await vi.advanceTimersByTimeAsync(50);
      expect(runtimeMock.readTaskCalls).toBe(3);
      expect(AsyncResult.getOrElse(registry.get(firstDetailAtom), () => null)?.detail?.body).toBe(
        "Updated while tab unmounted",
      );

      // Reused task ID with a new createdAt must not reuse the warm cache from the prior task.
      remountDetail2();
      await vi.advanceTimersByTimeAsync(50);
      runtimeMock.snapshot = {
        ...originalSnapshot,
        tasks: [
          {
            ...originalSnapshot.tasks[0]!,
            createdAt: "2026-11-30T10:00:00.000000Z",
            updatedAt: "2026-11-30T10:00:00.000000Z",
          },
        ],
      };
      runtimeMock.taskReadResult = {
        status: "ok",
        detail: {
          id: "t-1",
          updatedAt: "2026-11-30T10:00:00.000000Z",
          body: "Reused task body",
        },
        message: null,
      };
      await vi.advanceTimersByTimeAsync(BOARD_POLL_INTERVAL_MS);

      const reusedGate = Deferred.makeUnsafe<void>();
      runtimeMock.readTaskGate = reusedGate;
      const mountReusedDetail = registry.mount(reusedDetailAtom);
      const initialReused = registry.get(reusedDetailAtom);
      expect(initialReused._tag).toBe("Initial");
      expect(AsyncResult.getOrElse(initialReused, () => null)).toBeNull();
      expect(runtimeMock.readTaskCalls).toBe(4);

      runtimeMock.readTaskGate = null;
      Deferred.doneUnsafe(reusedGate, Exit.void);
      await vi.advanceTimersByTimeAsync(50);
      expect(AsyncResult.getOrElse(registry.get(reusedDetailAtom), () => null)?.detail?.body).toBe(
        "Reused task body",
      );

      mountReusedDetail();
      remountBoard2();
    } finally {
      runtimeMock.boardGate = null;
      runtimeMock.readTaskGate = null;
      runtimeMock.snapshot = originalSnapshot;
      runtimeMock.taskReadResult = originalTaskReadResult;
      registry.dispose();
      vi.useRealTimers();
    }
  });

  it("retains the last ready thread rollup across transient errors, supports legacy servers, and clears on unavailable", async () => {
    const testEnvId = EnvironmentId.make("env-anytask-rollup-test");
    const originalSnapshot = runtimeMock.snapshot;
    runtimeMock.getBoardCalls = 0;
    runtimeMock.boardError = null;
    runtimeMock.boardGate = null;
    runtimeMock.snapshot = {
      status: "ready",
      tasks: [],
      totalDoneCount: 250,
      threadRollup: {
        "thread-old-done": "done",
        "thread-blocked": "blocked",
      },
      message: null,
    };
    vi.useFakeTimers();
    const registry = AtomRegistry.make();
    const boardAtom = anytaskBoardAtom({ environmentId: testEnvId, input: EMPTY_ANYTASK_INPUT });
    const rollupAtom = anytaskThreadRollupAtom(testEnvId);
    try {
      const unmountBoard = registry.mount(boardAtom);
      await vi.advanceTimersByTimeAsync(50);

      const firstRollup = registry.get(rollupAtom);
      expect(firstRollup).toEqual({
        "thread-old-done": "done",
        "thread-blocked": "blocked",
      });

      // Unchanged next poll preserves object identity so subscribers stay quiet.
      runtimeMock.snapshot = {
        ...runtimeMock.snapshot,
        threadRollup: {
          "thread-old-done": "done",
          "thread-blocked": "blocked",
        },
      };
      await vi.advanceTimersByTimeAsync(BOARD_POLL_INTERVAL_MS);
      expect(registry.get(rollupAtom)).toBe(firstRollup);

      // Transient server error snapshot retains last ready rollup.
      runtimeMock.snapshot = {
        status: "error",
        tasks: [],
        totalDoneCount: 0,
        threadRollup: null,
        message: "anytask: store locked",
      };
      await vi.advanceTimersByTimeAsync(BOARD_POLL_INTERVAL_MS);
      expect(registry.get(rollupAtom)).toBe(firstRollup);

      // Transient RPC failure also retains last ready rollup.
      runtimeMock.boardError = new Error("transient transport failure");
      await vi.advanceTimersByTimeAsync(BOARD_POLL_INTERVAL_MS);
      expect(registry.get(rollupAtom)).toBe(firstRollup);

      // Legacy server response omitting threadRollup falls back to snapshot.tasks.
      runtimeMock.boardError = null;
      runtimeMock.snapshot = {
        status: "ready",
        tasks: [
          makeSummary({ id: "t-1", state: "done", threadKey: "thread-legacy" }),
          makeSummary({ id: "t-2", state: "in_progress", threadKey: "thread-legacy" }),
        ],
        totalDoneCount: 1,
        threadRollup: null,
        message: null,
      };
      await vi.advanceTimersByTimeAsync(BOARD_POLL_INTERVAL_MS);
      expect(registry.get(rollupAtom)).toEqual({ "thread-legacy": "in_progress" });

      // Unavailable status clears retained rollup.
      runtimeMock.snapshot = {
        status: "unavailable",
        tasks: [],
        totalDoneCount: 0,
        threadRollup: null,
        message: "Install anytask",
      };
      await vi.advanceTimersByTimeAsync(BOARD_POLL_INTERVAL_MS);
      expect(registry.get(rollupAtom)).toEqual({});

      unmountBoard();
    } finally {
      runtimeMock.boardError = null;
      runtimeMock.boardGate = null;
      runtimeMock.snapshot = originalSnapshot;
      registry.dispose();
      vi.useRealTimers();
    }
  });

  it("polls rollupOnly clients at the mobile cadence and preserves rollup on unchanged responses", async () => {
    const testEnvId = EnvironmentId.make("env-anytask-mobile-rollup-test");
    const originalSnapshot = runtimeMock.snapshot;
    runtimeMock.getBoardCalls = 0;
    runtimeMock.getBoardInputs = [];
    runtimeMock.boardError = null;
    runtimeMock.boardGate = null;
    runtimeMock.snapshot = {
      status: "ready",
      tasks: [],
      totalDoneCount: null,
      threadRollup: { "thread-a": "blocked" },
      rollupVersion: "ver-1",
      message: null,
    };
    const { anytaskBoardAtom: mobileBoardAtom, anytaskThreadRollupAtom: mobileRollupAtom } =
      createAnytaskBoardAtoms(connectionAtomRuntime, {
        input: ANYTASK_ROLLUP_ONLY_INPUT,
        pollIntervalMs: ANYTASK_MOBILE_POLL_INTERVAL_MS,
      });
    vi.useFakeTimers();
    const registry = AtomRegistry.make();
    const boardAtom = mobileBoardAtom({
      environmentId: testEnvId,
      input: ANYTASK_ROLLUP_ONLY_INPUT,
    });
    const rollupAtom = mobileRollupAtom(testEnvId);
    try {
      const unmount = registry.mount(boardAtom);
      await vi.advanceTimersByTimeAsync(50);

      expect(runtimeMock.getBoardInputs).toEqual([{ rollupOnly: true }]);
      const initialRollup = registry.get(rollupAtom);
      expect(initialRollup).toEqual({ "thread-a": "blocked" });

      // Does not poll again at the 5s web cadence.
      await vi.advanceTimersByTimeAsync(BOARD_POLL_INTERVAL_MS * 2);
      expect(runtimeMock.getBoardCalls).toBe(1);

      runtimeMock.snapshot = {
        status: "ready",
        tasks: [],
        totalDoneCount: null,
        threadRollup: null,
        rollupVersion: "ver-1",
        unchanged: true,
        message: null,
      };
      await vi.advanceTimersByTimeAsync(
        ANYTASK_MOBILE_POLL_INTERVAL_MS - BOARD_POLL_INTERVAL_MS * 2,
      );
      expect(runtimeMock.getBoardCalls).toBe(2);
      expect(runtimeMock.getBoardInputs[1]).toEqual({
        rollupOnly: true,
        knownRollupVersion: "ver-1",
      });
      expect(registry.get(rollupAtom)).toBe(initialRollup);

      unmount();
    } finally {
      runtimeMock.boardError = null;
      runtimeMock.boardGate = null;
      runtimeMock.snapshot = originalSnapshot;
      registry.dispose();
      vi.useRealTimers();
    }
  });
});
