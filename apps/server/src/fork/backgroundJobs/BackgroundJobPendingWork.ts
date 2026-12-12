import type { OrchestrationV2PendingBackgroundTask, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";

import type { BackgroundJobRecord } from "./BackgroundJobStore.ts";

const SERVER_BACKGROUND_JOB_TASK_ID_PREFIX = "background-job:";

export function toPendingBackgroundTask(
  record: Pick<BackgroundJobRecord, "id" | "name" | "command">,
): OrchestrationV2PendingBackgroundTask {
  const description = record.name?.trim() || record.command.trim();
  return {
    taskId: `${SERVER_BACKGROUND_JOB_TASK_ID_PREFIX}${record.id}`,
    kind: "command",
    awaited: true,
    ...(description.length > 0 ? { description } : {}),
  };
}

/**
 * The running server background jobs a thread waits on, to add to its
 * `derivePendingBackgroundWork` result. A thread with an active run waits on nothing.
 */
export function waitedBackgroundJobs(
  jobs: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
  hasActiveRun: boolean,
): ReadonlyArray<OrchestrationV2PendingBackgroundTask> {
  return hasActiveRun ? EMPTY_TASKS : jobs;
}

export interface BackgroundJobPendingWorkShape {
  readonly forThread: (threadId: ThreadId) => ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly activeThreadIds: () => ReadonlySet<ThreadId>;
}

const EMPTY_TASKS: ReadonlyArray<OrchestrationV2PendingBackgroundTask> = [];
const EMPTY_THREADS: ReadonlySet<ThreadId> = new Set();

/**
 * Synchronous read-only view of running server-owned background jobs per thread,
 * kept in sync with the job directory on disk so ProjectionStore can feed them
 * into `derivePendingBackgroundWork` without changing its service requirements.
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
