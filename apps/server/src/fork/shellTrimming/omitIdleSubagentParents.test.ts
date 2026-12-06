import { describe, expect, it } from "@effect/vitest";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts";
import { isLiveSubagentShell, ProjectId, ThreadId } from "@t3tools/contracts";
import type * as SqlClient from "effect/sql/SqlClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import type { ActiveShellIndexEntry } from "../../orchestration-v2/ProjectionStore.ts";
import {
  loadSubscriberShellSnapshot,
  omitIdleSubagentShells,
} from "../../orchestration-v2/ShellStream.ts";

function shellFixture(overrides: Partial<OrchestrationV2ThreadShell>): OrchestrationV2ThreadShell {
  return { id: "thread-a", archivedAt: null, ...overrides } as OrchestrationV2ThreadShell;
}

describe("omitIdleSubagentShells with omitIdleSubagentParents", () => {
  const row = (
    id: string,
    parent: string | null,
    overrides: Partial<OrchestrationV2ThreadShell> = {},
  ) =>
    shellFixture({
      id: ThreadId.make(id),
      lineage: {
        parentThreadId: parent === null ? null : ThreadId.make(parent),
        relationshipToParent: parent === null ? null : "subagent",
        rootThreadId: ThreadId.make("root"),
      },
      status: "completed",
      activityRunStatus: null,
      pendingRuntimeRequest: null,
      pendingBackgroundTasks: [],
      ...overrides,
    });

  it("drops idle parents without live descendants while keeping chains above live children, side chats, and forks", () => {
    const threads = [
      row("root", null),
      row("idle", "root"),
      row("running", "root", { activityRunStatus: "running" }),
      row("queued", "root", { status: "queued" }),
      row("asking", "root", {
        pendingRuntimeRequest: {
          id: "request" as never,
          kind: "user_input",
          createdAt: DateTime.makeUnsafe(0),
        },
      }),
      row("background", "root", {
        pendingBackgroundTasks: [{ kind: "subagent" } as never],
      }),
      row("middle", "root"),
      row("grandchild", "middle"),
      row("upper", "root"),
      row("lower", "upper"),
      row("deep", "lower", { activityRunStatus: "running" }),
      row("chat-parent", "root"),
      row("chat-sibling", "chat-parent"),
      row("chat", "chat-parent", {
        lineage: {
          parentThreadId: ThreadId.make("chat-parent"),
          relationshipToParent: null,
          rootThreadId: ThreadId.make("root"),
          sideChat: true,
        },
      }),
      row("fork-parent", "root"),
      row("fork", "fork-parent", {
        lineage: {
          parentThreadId: ThreadId.make("fork-parent"),
          relationshipToParent: "fork",
          rootThreadId: ThreadId.make("root"),
        },
      }),
    ];
    const live = ["root", "running", "queued", "asking", "background"];
    expect(omitIdleSubagentShells(threads).map((thread) => thread.id)).toEqual([
      ...live,
      "middle",
      "upper",
      "lower",
      "deep",
      "chat-parent",
      "chat",
      "fork",
    ]);
    expect(
      omitIdleSubagentShells(threads, { omitIdleSubagentParents: true }).map((thread) => thread.id),
    ).toEqual([...live, "upper", "lower", "deep", "chat-parent", "chat", "fork-parent", "fork"]);
  });
});

describe("loadSubscriberShellSnapshot with omitIdleSubagentParents", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const nowMs = 100 * DAY;
  const fakeSql = {
    withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
  } as unknown as SqlClient.SqlClient;

  const makeShell = (
    id: string,
    overrides: Partial<OrchestrationV2ThreadShell> = {},
  ): OrchestrationV2ThreadShell =>
    shellFixture({
      id: ThreadId.make(id),
      projectId: ProjectId.make("project-a"),
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: ThreadId.make(id),
      },
      status: "completed",
      activityRunStatus: null,
      pendingRuntimeRequest: null,
      pendingBackgroundTasks: [],
      settledOverride: null,
      settledAt: null,
      pinnedAt: null,
      pinOrderKey: null,
      snoozedUntil: null,
      ...overrides,
    });

  const toIndexEntry = (
    shell: OrchestrationV2ThreadShell,
    overrides: Partial<Pick<ActiveShellIndexEntry, "mayBeLive" | "hasRemoteTasks">> = {},
  ): ActiveShellIndexEntry => ({
    id: shell.id,
    projectId: shell.projectId,
    lineage: shell.lineage,
    ...(shell.delegatedFrom === undefined ? {} : { delegatedFrom: shell.delegatedFrom }),
    settledOverride: shell.settledOverride,
    settledAt: shell.settledAt,
    pinnedAt: shell.pinnedAt,
    pinOrderKey: shell.pinOrderKey,
    snoozedUntil: shell.snoozedUntil,
    mayBeLive: overrides.mayBeLive ?? isLiveSubagentShell(shell),
    hasRemoteTasks: overrides.hasRemoteTasks ?? false,
  });

  const loadComparison = (input: {
    readonly shells: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly index: ReadonlyArray<ActiveShellIndexEntry>;
    readonly options: {
      readonly omitIdleSubagents: boolean;
      readonly omitIdleSubagentParents: boolean;
      readonly omitOlderSettled: boolean;
    };
  }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      let readIds: ReadonlyArray<ThreadId> | undefined;
      const run = (filterByIds: boolean) =>
        loadSubscriberShellSnapshot({
          sql: fakeSql,
          listShellIndex: Effect.succeed(input.index),
          readThreads: (threadIds) => {
            if (filterByIds) readIds = threadIds;
            const idSet = threadIds === undefined ? null : new Set(threadIds);
            return Effect.succeed(
              Effect.succeed({
                schemaVersion: 1,
                snapshotSequence: 9,
                threads:
                  !filterByIds || idSet === null
                    ? input.shells
                    : input.shells.filter((thread) => idSet.has(thread.id)),
                archivedThreads: [],
              }),
            );
          },
          listProjects: Effect.succeed([]),
          latestSequence: Effect.succeed(9),
          options: input.options,
        });
      const viaIndex = yield* run(true);
      const viaFull = yield* run(false);
      return { viaIndex, viaFull, readIds };
    });

  const newestSettled = Array.from({ length: 25 }, (_, index) =>
    makeShell(`new-${index}`, {
      settledOverride: "settled",
      settledAt: DateTime.makeUnsafe(nowMs - index * 60_000),
    }),
  );

  it.effect(
    "drops an older-settled fork under an idle subagent and keeps the chain when a live child sits below it",
    () =>
      Effect.gen(function* () {
        const root = makeShell("old-root", {
          settledOverride: "settled",
          settledAt: DateTime.makeUnsafe(nowMs - 30 * DAY),
        });
        const idleSub = makeShell("idle-sub", {
          lineage: {
            parentThreadId: root.id,
            relationshipToParent: "subagent",
            rootThreadId: root.id,
          },
        });
        const oldFork = makeShell("old-fork", {
          lineage: {
            parentThreadId: idleSub.id,
            relationshipToParent: "fork",
            rootThreadId: root.id,
          },
          settledOverride: "settled",
          settledAt: DateTime.makeUnsafe(nowMs - 30 * DAY),
        });
        const options = {
          omitIdleSubagents: true,
          omitIdleSubagentParents: true,
          omitOlderSettled: true,
        };
        const withoutLive = [...newestSettled, root, idleSub, oldFork];
        const dropped = yield* loadComparison({
          shells: withoutLive,
          index: withoutLive.map((shell) => toIndexEntry(shell)),
          options,
        });
        expect(dropped.viaIndex.snapshot).toEqual(dropped.viaFull.snapshot);
        expect(dropped.viaIndex.snapshot.threads.map((thread) => thread.id)).toEqual(
          newestSettled.map((thread) => thread.id),
        );

        const deepLive = makeShell("deep-live", {
          lineage: {
            parentThreadId: oldFork.id,
            relationshipToParent: "subagent",
            rootThreadId: root.id,
          },
          activityRunStatus: "running",
        });
        const withLive = [...withoutLive, deepLive];
        const kept = yield* loadComparison({
          shells: withLive,
          index: withLive.map((shell) => toIndexEntry(shell)),
          options,
        });
        expect(kept.viaIndex.snapshot).toEqual(kept.viaFull.snapshot);
        expect(kept.viaIndex.snapshot.threads.map((thread) => thread.id)).toEqual([
          ...newestSettled.map((thread) => thread.id),
          "old-root",
          "idle-sub",
          "old-fork",
          "deep-live",
        ]);
      }),
  );

  it.effect("matches full trimming despite mayBeLive false positives and expired snoozes", () =>
    Effect.gen(function* () {
      const root = makeShell("fp-root", {
        settledOverride: "settled",
        settledAt: DateTime.makeUnsafe(nowMs - 30 * DAY),
      });
      const fpParent = makeShell("fp-parent", {
        lineage: {
          parentThreadId: root.id,
          relationshipToParent: "subagent",
          rootThreadId: root.id,
        },
      });
      const fpChild = makeShell("fp-child", {
        lineage: {
          parentThreadId: fpParent.id,
          relationshipToParent: "subagent",
          rootThreadId: root.id,
        },
      });
      const expiredSnooze = makeShell("expired-snooze", {
        settledOverride: "settled",
        settledAt: DateTime.makeUnsafe(nowMs - 30 * DAY),
        snoozedUntil: DateTime.makeUnsafe(nowMs - 1_000),
      });
      const shells = [...newestSettled, root, fpParent, fpChild, expiredSnooze];
      const index = shells.map((shell) =>
        toIndexEntry(shell, { mayBeLive: shell.id === fpChild.id }),
      );
      const result = yield* loadComparison({
        shells,
        index,
        options: {
          omitIdleSubagents: true,
          omitIdleSubagentParents: true,
          omitOlderSettled: true,
        },
      });
      // Coarse pass fetches the false-positive chain and expired snooze; exact pass drops all of them.
      expect(result.readIds).toContain(fpChild.id);
      expect(result.readIds).toContain(expiredSnooze.id);
      expect(result.viaIndex.snapshot).toEqual(result.viaFull.snapshot);
      expect(result.viaIndex.snapshot.threads.map((thread) => thread.id)).toEqual(
        newestSettled.map((thread) => thread.id),
      );
    }),
  );

  it.effect("terminates cleanly on parent cycles and dangling archived intermediates", () =>
    Effect.gen(function* () {
      const idleA = makeShell("idle-cyc-a", {
        lineage: {
          parentThreadId: ThreadId.make("idle-cyc-b"),
          relationshipToParent: "subagent",
          rootThreadId: ThreadId.make("idle-cyc-a"),
        },
      });
      const idleB = makeShell("idle-cyc-b", {
        lineage: {
          parentThreadId: ThreadId.make("idle-cyc-a"),
          relationshipToParent: "subagent",
          rootThreadId: ThreadId.make("idle-cyc-a"),
        },
      });
      const liveA = makeShell("live-cyc-a", {
        lineage: {
          parentThreadId: ThreadId.make("live-cyc-b"),
          relationshipToParent: "subagent",
          rootThreadId: ThreadId.make("live-cyc-a"),
        },
        activityRunStatus: "running",
      });
      const liveB = makeShell("live-cyc-b", {
        lineage: {
          parentThreadId: ThreadId.make("live-cyc-a"),
          relationshipToParent: "subagent",
          rootThreadId: ThreadId.make("live-cyc-a"),
        },
      });
      const danglingChild = makeShell("dangling-live", {
        lineage: {
          parentThreadId: ThreadId.make("archived-missing"),
          relationshipToParent: "subagent",
          rootThreadId: ThreadId.make("old-dangling-root"),
        },
        activityRunStatus: "running",
      });
      const danglingRoot = makeShell("old-dangling-root", {
        settledOverride: "settled",
        settledAt: DateTime.makeUnsafe(nowMs - 30 * DAY),
      });
      const shells = [...newestSettled, idleA, idleB, liveA, liveB, danglingChild, danglingRoot];
      const result = yield* loadComparison({
        shells,
        index: shells.map((shell) => toIndexEntry(shell)),
        options: {
          omitIdleSubagents: true,
          omitIdleSubagentParents: true,
          omitOlderSettled: true,
        },
      });
      expect(result.viaIndex.snapshot).toEqual(result.viaFull.snapshot);
      expect(result.viaIndex.snapshot.threads.map((thread) => thread.id)).toEqual([
        ...newestSettled.map((thread) => thread.id),
        "live-cyc-a",
        "live-cyc-b",
        "dangling-live",
        "old-dangling-root",
      ]);
    }),
  );

  it.effect(
    "matches full trimming across deterministic random forests and cycles for every flag mode",
    () =>
      Effect.gen(function* () {
        let seed = 0x51a7_2026;
        const nextInt = (max: number) => {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          return seed % max;
        };
        const modes = [
          { omitIdleSubagents: true, omitIdleSubagentParents: true, omitOlderSettled: true },
          { omitIdleSubagents: true, omitIdleSubagentParents: true, omitOlderSettled: false },
          { omitIdleSubagents: true, omitIdleSubagentParents: false, omitOlderSettled: true },
          { omitIdleSubagents: false, omitIdleSubagentParents: true, omitOlderSettled: true },
        ] as const;

        for (let trial = 0; trial < 60; trial += 1) {
          const count = 20 + nextInt(25);
          const ids = Array.from({ length: count }, (_, idx) => ThreadId.make(`t-${trial}-${idx}`));
          const shells: Array<OrchestrationV2ThreadShell> = [];
          const index: Array<ActiveShellIndexEntry> = [];
          for (let idx = 0; idx < count; idx += 1) {
            const id = ids[idx]!;
            const kind = nextInt(10);
            const hasParent = idx > 0 && kind >= 4;
            const parentIdx =
              nextInt(12) === 0
                ? nextInt(count) // occasional forward edge / cycle
                : nextInt(Math.max(1, idx));
            const parentThreadId = !hasParent
              ? null
              : nextInt(15) === 0
                ? ThreadId.make(`missing-${trial}-${idx}`)
                : ids[parentIdx]!;
            const rootThreadId = parentThreadId === null ? id : ids[nextInt(Math.max(1, idx + 1))]!;
            const relationshipToParent =
              parentThreadId === null ? null : kind < 7 ? ("subagent" as const) : ("fork" as const);
            const sideChat = relationshipToParent !== "subagent" && nextInt(12) === 0;
            const workflowStep = relationshipToParent === null && !sideChat && nextInt(12) === 0;
            const settled = nextInt(3) !== 0;
            const settledAt = settled
              ? DateTime.makeUnsafe(nowMs - (1 + nextInt(40)) * 10_000)
              : null;
            const snoozeRoll = nextInt(8);
            const snoozedUntil =
              snoozeRoll === 0
                ? DateTime.makeUnsafe(nowMs + 60_000)
                : snoozeRoll === 1
                  ? DateTime.makeUnsafe(nowMs - 60_000)
                  : null;
            const live = nextInt(6) === 0;
            const hasRemoteTasks = nextInt(10) === 0;
            const delegated = nextInt(14) === 0;
            const shell = makeShell(id, {
              projectId: ProjectId.make(nextInt(2) === 0 ? "project-a" : "project-b"),
              lineage: {
                parentThreadId,
                relationshipToParent,
                rootThreadId,
                ...(sideChat ? { sideChat: true } : {}),
                ...(workflowStep ? { workflowStep: true } : {}),
              },
              ...(delegated
                ? {
                    delegatedFrom: {
                      environmentId: "env-remote" as never,
                      threadId: ThreadId.make("remote-parent"),
                      title: "Remote",
                    },
                  }
                : {}),
              settledOverride: settled ? "settled" : null,
              settledAt,
              pinnedAt: nextInt(10) === 0 ? DateTime.makeUnsafe(nowMs - 5_000) : null,
              snoozedUntil,
              activityRunStatus: live ? "running" : null,
            });
            shells.push(shell);
            index.push(
              toIndexEntry(shell, {
                mayBeLive: live || nextInt(5) === 0,
                hasRemoteTasks,
              }),
            );
          }

          for (const options of modes) {
            const { viaIndex, viaFull } = yield* loadComparison({ shells, index, options });
            expect(viaIndex.snapshot).toEqual(viaFull.snapshot);
            expect(viaIndex.subagentThreadIds).toEqual(viaFull.subagentThreadIds);
          }
        }
      }),
  );
});
