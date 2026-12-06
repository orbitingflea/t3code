import type {
  OrchestrationV2OlderSettledCount,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import {
  isListedThreadLineage,
  isLiveSubagentShell,
  isOlderSettledThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type { ActiveShellIndexEntry } from "../../orchestration-v2/ProjectionStore.ts";

export function keepTrimmedThreads<T extends ActiveShellIndexEntry | OrchestrationV2ThreadShell>(
  rows: ReadonlyArray<T>,
  omitOlderSettled: boolean,
  beforeMs: number | undefined,
  isActive: (row: T) => boolean,
  nowMs?: number,
): ReadonlyArray<T> {
  const byId = new Map(rows.map((row) => [row.id, row] as const));
  const kept = new Set<string>();
  const queue: Array<T> = [];
  const add = (row: T | undefined) => {
    if (row === undefined || kept.has(row.id)) return;
    kept.add(row.id);
    queue.push(row);
  };
  for (const row of rows) {
    if (
      isActive(row) ||
      (row.lineage.relationshipToParent !== "subagent" &&
        (!isListedThreadLineage(row.lineage) ||
          !omitOlderSettled ||
          beforeMs === undefined ||
          !isOlderSettledThreadShell(row, beforeMs) ||
          row.pinnedAt != null ||
          (row.snoozedUntil != null &&
            (nowMs === undefined || DateTime.toEpochMillis(row.snoozedUntil) > nowMs))))
    )
      add(row);
  }
  for (let i = 0; i < queue.length; i += 1) {
    const { lineage } = queue[i]!;
    const parent = lineage.parentThreadId === null ? undefined : byId.get(lineage.parentThreadId);
    if (!isListedThreadLineage(lineage)) {
      add(parent);
      if (omitOlderSettled) add(byId.get(lineage.rootThreadId));
    } else if (parent?.lineage.relationshipToParent === "subagent") add(parent);
  }
  return rows.filter((row) => kept.has(row.id));
}

export function trimShellSnapshotWithoutIdleSubagentParents(
  base: OrchestrationV2ShellSnapshot,
  facts: {
    readonly olderSettledBeforeMs: number | undefined;
    readonly olderSettledCounts: ReadonlyArray<OrchestrationV2OlderSettledCount>;
    readonly remoteTaskParentIds: ReadonlySet<string>;
  },
  options: { readonly omitOlderSettled: boolean; readonly now: DateTime.Utc },
): OrchestrationV2ShellSnapshot {
  const nowMs = DateTime.toEpochMillis(options.now);
  const threads = keepTrimmedThreads(
    base.threads,
    options.omitOlderSettled,
    facts.olderSettledBeforeMs,
    (thread) => isLiveSubagentShell(thread) || facts.remoteTaskParentIds.has(thread.id),
    nowMs,
  );
  if (!options.omitOlderSettled) return { ...base, threads };
  return {
    ...base,
    threads,
    olderSettled: {
      before: DateTime.formatIso(DateTime.makeUnsafe(facts.olderSettledBeforeMs ?? nowMs)),
      asOfSequence: base.snapshotSequence,
      counts: facts.olderSettledCounts,
    },
  };
}

export function shellSubscriberThreadIdsWithoutIdleSubagentParents(
  index: ReadonlyArray<ActiveShellIndexEntry>,
  olderSettledBeforeMs: number | undefined,
  omitOlderSettled: boolean,
): ReadonlyArray<ThreadId> {
  return keepTrimmedThreads(
    index,
    omitOlderSettled,
    olderSettledBeforeMs,
    (entry) => entry.mayBeLive || entry.hasRemoteTasks,
  ).map((entry) => entry.id);
}
