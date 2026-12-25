import {
  AVAILABLE_CONNECTION_STATE,
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
  type ConnectionCatalogEntry,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ANYTASK_WS_METHODS,
  AnytaskTaskId,
  type AnytaskSnapshot,
} from "@t3tools/contracts/fork/anytaskDashboard";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { vi } from "vite-plus/test";

import {
  ANYTASK_BOARD_POLL_INTERVAL_MS,
  ANYTASK_UNAVAILABLE_POLL_INTERVAL_MS,
  createAnytaskBoardAtoms,
  EMPTY_ANYTASK_INPUT,
  formatAnytaskThreadStatusPrefix,
  resolveAnytaskThreadStatusPrefix,
  resolveDisplayAnytaskState,
} from "./anytaskThreadStatus.ts";

describe("anytaskThreadStatus", () => {
  it("resolves single-code-point emoji prefixes for active and completed states only", () => {
    const rollup = {
      "thread-blocked": "blocked",
      "thread-progress": "in_progress",
      "thread-done": "done",
      "thread-todo": "todo",
    } as const;

    expect(resolveDisplayAnytaskState(rollup, ThreadId.make("thread-blocked"))).toBe("blocked");
    expect(resolveDisplayAnytaskState(rollup, ThreadId.make("thread-progress"))).toBe(
      "in_progress",
    );
    expect(resolveDisplayAnytaskState(rollup, ThreadId.make("thread-done"))).toBe("done");
    expect(resolveDisplayAnytaskState(rollup, ThreadId.make("thread-todo"))).toBeNull();
    expect(resolveDisplayAnytaskState(rollup, ThreadId.make("thread-missing"))).toBeNull();
    expect(resolveDisplayAnytaskState(rollup, ThreadId.make("toString"))).toBeNull();

    expect(resolveAnytaskThreadStatusPrefix(rollup, ThreadId.make("thread-blocked"))).toBe(
      "\u{1f514} ",
    );
    expect(resolveAnytaskThreadStatusPrefix(rollup, ThreadId.make("thread-progress"))).toBe(
      "\u23e9 ",
    );
    expect(resolveAnytaskThreadStatusPrefix(rollup, ThreadId.make("thread-done"))).toBe("\u2705 ");
    expect(resolveAnytaskThreadStatusPrefix(rollup, ThreadId.make("thread-todo"))).toBeNull();
    expect(formatAnytaskThreadStatusPrefix(null)).toBeNull();
  });

  it.live(
    "polls board snapshots, retains rollup across errors, backs off on unavailable, and stops on unmount",
    () =>
      Effect.gen(function* () {
        const envId = EnvironmentId.make("env-client-runtime-anytask");
        let getBoardCalls = 0;
        let snapshot: AnytaskSnapshot = {
          status: "ready",
          tasks: [],
          totalDoneCount: 1,
          threadRollup: {
            "thread-blocked": "blocked",
            "thread-done": "done",
          },
          message: null,
        };

        const target = new PrimaryConnectionTarget({
          environmentId: envId,
          label: "Test environment",
          httpBaseUrl: "https://anytask.example.test",
          wsBaseUrl: "wss://anytask.example.test",
        });
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target,
          state: yield* SubscriptionRef.make<SupervisorConnectionState>({
            ...AVAILABLE_CONNECTION_STATE,
            phase: "connected",
            desired: true,
            network: "online",
            attempt: 1,
            generation: 1,
          }),
          session: yield* SubscriptionRef.make(
            Option.some({
              client: {
                [ANYTASK_WS_METHODS.getBoard]: () =>
                  Effect.sync(() => {
                    getBoardCalls += 1;
                    return snapshot;
                  }),
              },
              ready: Effect.void,
            } as unknown as RpcSession),
          ),
          prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });

        const envRegistry = {
          entries: yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
            new Map(),
          ),
          run: ((_id, effect) =>
            Effect.provideService(
              effect,
              EnvironmentSupervisor.EnvironmentSupervisor,
              supervisor,
            )) as EnvironmentRegistry.EnvironmentRegistry["Service"]["run"],
          followStream: ((_id, stream) =>
            Stream.provideService(
              stream,
              EnvironmentSupervisor.EnvironmentSupervisor,
              supervisor,
            )) as EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"],
          stateChanges: () => SubscriptionRef.changes(supervisor.state),
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];

        const runtime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, envRegistry),
        );
        const { anytaskBoardAtom, anytaskThreadRollupAtom } = createAnytaskBoardAtoms(runtime);
        const boardAtom = anytaskBoardAtom({ environmentId: envId, input: EMPTY_ANYTASK_INPUT });
        const rollupAtom = anytaskThreadRollupAtom(envId);

        vi.useFakeTimers({
          toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
        });
        const registry = AtomRegistry.make();
        yield* Effect.promise(async () => {
          try {
            const unmount = registry.mount(boardAtom);
            await vi.advanceTimersByTimeAsync(50);

            expect(getBoardCalls).toBe(1);
            const firstRollup = registry.get(rollupAtom);
            expect(firstRollup).toEqual({
              "thread-blocked": "blocked",
              "thread-done": "done",
            });

            snapshot = {
              status: "error",
              tasks: [],
              totalDoneCount: 0,
              threadRollup: null,
              message: "locked",
            };
            await vi.advanceTimersByTimeAsync(ANYTASK_BOARD_POLL_INTERVAL_MS);
            expect(getBoardCalls).toBe(2);
            expect(registry.get(rollupAtom)).toBe(firstRollup);

            snapshot = {
              status: "ready",
              tasks: [
                {
                  id: AnytaskTaskId.make("t-1"),
                  title: "Legacy task",
                  overview: null,
                  state: "in_progress",
                  projects: [],
                  threadKey: "thread-legacy",
                  status: null,
                  ask: null,
                  createdAt: "2026-12-24T00:00:00.000Z",
                  updatedAt: "2026-12-24T00:00:00.000Z",
                  hasBody: false,
                },
              ],
              totalDoneCount: 0,
              threadRollup: null,
              message: null,
            };
            await vi.advanceTimersByTimeAsync(ANYTASK_BOARD_POLL_INTERVAL_MS);
            expect(getBoardCalls).toBe(3);
            expect(registry.get(rollupAtom)).toEqual({ "thread-legacy": "in_progress" });

            snapshot = {
              status: "unavailable",
              tasks: [],
              totalDoneCount: 0,
              threadRollup: null,
              message: "Install anytask",
            };
            await vi.advanceTimersByTimeAsync(ANYTASK_BOARD_POLL_INTERVAL_MS);
            expect(getBoardCalls).toBe(4);
            expect(registry.get(rollupAtom)).toEqual({});

            await vi.advanceTimersByTimeAsync(ANYTASK_BOARD_POLL_INTERVAL_MS * 2);
            expect(getBoardCalls).toBe(4);

            await vi.advanceTimersByTimeAsync(
              ANYTASK_UNAVAILABLE_POLL_INTERVAL_MS - ANYTASK_BOARD_POLL_INTERVAL_MS * 2,
            );
            expect(getBoardCalls).toBe(5);

            unmount();
            await vi.advanceTimersByTimeAsync(ANYTASK_UNAVAILABLE_POLL_INTERVAL_MS * 2);
            expect(getBoardCalls).toBe(5);
          } finally {
            registry.dispose();
            vi.useRealTimers();
          }
        });
      }),
  );
});
