import type { OrchestrationV2PendingBackgroundTask } from "@t3tools/contracts/orchestrationV2";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";

import type { BackgroundJobRecord } from "./BackgroundJobStore.ts";

const SERVER_BACKGROUND_JOB_TASK_ID_PREFIX = "background-job:";

export function toPendingBackgroundTask(
  record: Pick<BackgroundJobRecord, "id" | "runId" | "name" | "command">,
): OrchestrationV2PendingBackgroundTask {
  const description = record.name?.trim() || record.command.trim();
  return {
    taskId: `${SERVER_BACKGROUND_JOB_TASK_ID_PREFIX}${record.id}`,
    ...(record.runId === undefined ? {} : { runId: record.runId }),
    kind: "command",
    awaited: true,
    ...(description.length > 0 ? { description } : {}),
  };
}

/**
 * The server background jobs a thread waits on, to add to its
 * `derivePendingBackgroundWork` result. A thread with an active run waits on nothing.
 */
export function waitedBackgroundJobs(
  jobs: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
  hasActiveRun: boolean,
): ReadonlyArray<OrchestrationV2PendingBackgroundTask> {
  return hasActiveRun ? EMPTY_TASKS : jobs;
}

/**
 * Merges active server background-job threads into awareness candidate IDs without duplicates.
 */
export function mergeBackgroundJobThreadIds(
  candidateIds: ReadonlyArray<ThreadId>,
  activeJobThreadIds: ReadonlySet<ThreadId>,
): ReadonlyArray<ThreadId> {
  if (activeJobThreadIds.size === 0) return candidateIds;
  const merged = new Set(candidateIds);
  for (const threadId of activeJobThreadIds) {
    merged.add(threadId);
  }
  return Array.from(merged);
}

export interface BackgroundJobPendingWorkShape {
  readonly forThread: (threadId: ThreadId) => ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly activeThreadIds: () => ReadonlySet<ThreadId>;
}

const EMPTY_TASKS: ReadonlyArray<OrchestrationV2PendingBackgroundTask> = [];
const EMPTY_THREADS: ReadonlySet<ThreadId> = new Set();

/**
 * Synchronous read-only view of the server-owned background jobs that still owe their thread a
 * wake, kept in sync with the job directory on disk. ProjectionStore is its only reader: it serves
 * them as a thread's `backgroundJobs` records and in its shell.
 */
export class BackgroundJobPendingWork extends Context.Reference<BackgroundJobPendingWorkShape>(
  "t3/fork/backgroundJobs/BackgroundJobPendingWork",
  {
    defaultValue: () => ({
      forThread: () => EMPTY_TASKS,
      activeThreadIds: () => EMPTY_THREADS,
    }),
  },
) {}
