import type { OrchestrationV2PendingBackgroundTask } from "@t3tools/contracts/orchestrationV2";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";

import {
  type BackgroundJobPendingWorkShape,
  toPendingBackgroundTask,
} from "./BackgroundJobPendingWork.ts";
import type { BackgroundJobRecord } from "./BackgroundJobStore.ts";

const DELIVERED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const FOREGROUND_LOG_RETENTION_MS = 24 * 60 * 60 * 1000;
export const MAX_RETAINED_DELIVERED_JOBS = 1_000;
const LIST_MAX_JOBS = 100;

const EMPTY_TASKS: ReadonlyArray<OrchestrationV2PendingBackgroundTask> = [];
const EMPTY_THREADS: ReadonlySet<ThreadId> = new Set();

type SettledRetention = {
  readonly settledAt: number;
  readonly expiresAt: number;
  readonly foregroundLog: boolean;
};

function settledRetention(record: BackgroundJobRecord): SettledRetention | undefined {
  const raw =
    record.deliveredAt ??
    record.stoppedAt ??
    (record.foregroundLog ? (record.finishedAt ?? record.startedAt) : undefined);
  if (raw === undefined) return undefined;
  const settledAt = Date.parse(raw);
  if (!Number.isFinite(settledAt)) return undefined;
  const foregroundLog = record.foregroundLog === true;
  const retentionMs = foregroundLog ? FOREGROUND_LOG_RETENTION_MS : DELIVERED_RETENTION_MS;
  return { settledAt, expiresAt: settledAt + retentionMs, foregroundLog };
}

export function isExpiredRecord(record: BackgroundJobRecord, nowMs: number): boolean {
  const retention = settledRetention(record);
  return retention !== undefined && nowMs >= retention.expiresAt;
}

export function needsInspection(record: BackgroundJobRecord): boolean {
  return (
    !record.foregroundLog && record.deliveredAt === undefined && record.stoppedAt === undefined
  );
}

export interface PendingJobEntry {
  readonly record: BackgroundJobRecord;
  readonly task: OrchestrationV2PendingBackgroundTask;
}

export interface BackgroundJobIndex {
  readonly isKnown: (id: string) => boolean;
  readonly hasRecord: (id: string) => boolean;
  readonly hasExpiration: (id: string) => boolean;
  readonly getRecord: (id: string) => BackgroundJobRecord | undefined;
  readonly getPending: (id: string) => PendingJobEntry | null | undefined;
  readonly pendingIds: () => Array<string>;
  readonly pendingIdsForThread: (threadId: ThreadId) => Array<string>;
  readonly listForThread: (threadId: ThreadId, nowMs: number) => Array<BackgroundJobRecord>;
  readonly upsert: (record: BackgroundJobRecord) => {
    readonly earliestExpiryMovedEarlier: boolean;
    readonly overflowed: boolean;
  };
  readonly markUnreadable: (id: string) => void;
  readonly deletePending: (id: string) => void;
  readonly collectExpired: (nowMs: number) => Array<string>;
  readonly evictMany: (ids: ReadonlyArray<string>) => void;
  readonly nextExpiryAtMs: () => number | undefined;
  readonly pendingWork: BackgroundJobPendingWorkShape;
}

export function makeBackgroundJobIndex(options?: {
  readonly maxRetainedDelivered?: number;
}): BackgroundJobIndex {
  const maxRetainedDelivered = options?.maxRetainedDelivered ?? MAX_RETAINED_DELIVERED_JOBS;
  // Non-foregroundLog, non-expired job records.
  const recordsById = new Map<string, BackgroundJobRecord>();
  const historyByThread = new Map<ThreadId, Map<string, BackgroundJobRecord>>();
  // All delivered jobs (including foregroundLog) mapped to their settlement and expiry epoch ms.
  const expirations = new Map<string, SettledRetention>();
  let foregroundExpirationCount = 0;
  let earliestExpiry: number | undefined;

  // Undelivered background jobs blocking their thread. Null marks an unreadable job.json.
  const pending = new Map<string, PendingJobEntry | null>();
  const pendingEntriesByThread = new Map<
    ThreadId,
    Map<string, OrchestrationV2PendingBackgroundTask>
  >();
  const pendingByThread = new Map<ThreadId, ReadonlyArray<OrchestrationV2PendingBackgroundTask>>();
  let activeThreadsSnapshot: ReadonlySet<ThreadId> = EMPTY_THREADS;

  const recomputeEarliestExpiry = () => {
    let min: number | undefined;
    for (const entry of expirations.values()) {
      if (min === undefined || entry.expiresAt < min) min = entry.expiresAt;
    }
    earliestExpiry = min;
  };

  const setExpiration = (id: string, retention: SettledRetention | undefined): boolean => {
    const previous = expirations.get(id);
    if (previous?.foregroundLog) foregroundExpirationCount -= 1;
    if (retention === undefined) {
      if (previous !== undefined) {
        expirations.delete(id);
        if (previous.expiresAt === earliestExpiry) recomputeEarliestExpiry();
      }
      return false;
    }
    expirations.set(id, retention);
    if (retention.foregroundLog) foregroundExpirationCount += 1;
    if (earliestExpiry === undefined || retention.expiresAt < earliestExpiry) {
      earliestExpiry = retention.expiresAt;
      return true;
    }
    if (
      previous !== undefined &&
      previous.expiresAt === earliestExpiry &&
      retention.expiresAt > previous.expiresAt
    ) {
      recomputeEarliestExpiry();
    }
    return false;
  };

  const removeHistory = (id: string) => {
    const existing = recordsById.get(id);
    if (existing === undefined) return;
    recordsById.delete(id);
    const threadRecords = historyByThread.get(existing.threadId);
    if (threadRecords !== undefined) {
      threadRecords.delete(id);
      if (threadRecords.size === 0) historyByThread.delete(existing.threadId);
    }
  };

  const syncThreadPending = (threadId: ThreadId) => {
    const threadEntries = pendingEntriesByThread.get(threadId);
    const hadThread = pendingByThread.has(threadId);
    if (threadEntries === undefined || threadEntries.size === 0) {
      pendingEntriesByThread.delete(threadId);
      if (!hadThread) return;
      pendingByThread.delete(threadId);
      activeThreadsSnapshot =
        pendingByThread.size === 0 ? EMPTY_THREADS : new Set(pendingByThread.keys());
      return;
    }
    pendingByThread.set(threadId, [...threadEntries.values()]);
    if (!hadThread) {
      activeThreadsSnapshot = new Set(pendingByThread.keys());
    }
  };

  const deletePending = (id: string) => {
    const existing = pending.get(id);
    if (existing === undefined) return;
    pending.delete(id);
    if (existing !== null) {
      pendingEntriesByThread.get(existing.record.threadId)?.delete(id);
      syncThreadPending(existing.record.threadId);
    }
  };

  const upsert = (record: BackgroundJobRecord) => {
    if (record.foregroundLog) {
      removeHistory(record.id);
      deletePending(record.id);
      const earliestExpiryMovedEarlier = setExpiration(record.id, settledRetention(record));
      return {
        earliestExpiryMovedEarlier,
        overflowed: foregroundExpirationCount > maxRetainedDelivered,
      };
    }

    const previous = recordsById.get(record.id);
    if (previous !== undefined && previous.threadId !== record.threadId) {
      const oldThreadRecords = historyByThread.get(previous.threadId);
      if (oldThreadRecords !== undefined) {
        oldThreadRecords.delete(record.id);
        if (oldThreadRecords.size === 0) historyByThread.delete(previous.threadId);
      }
    }
    recordsById.set(record.id, record);
    let threadRecords = historyByThread.get(record.threadId);
    if (threadRecords === undefined) {
      threadRecords = new Map();
      historyByThread.set(record.threadId, threadRecords);
    }
    threadRecords.set(record.id, record);

    if (needsInspection(record)) {
      const prevPending = pending.get(record.id);
      const task = toPendingBackgroundTask(record);
      pending.set(record.id, { record, task });
      if (
        prevPending !== null &&
        prevPending !== undefined &&
        prevPending.record.threadId !== record.threadId
      ) {
        pendingEntriesByThread.get(prevPending.record.threadId)?.delete(record.id);
        syncThreadPending(prevPending.record.threadId);
      }
      let threadEntries = pendingEntriesByThread.get(record.threadId);
      if (threadEntries === undefined) {
        threadEntries = new Map();
        pendingEntriesByThread.set(record.threadId, threadEntries);
      }
      threadEntries.set(record.id, task);
      syncThreadPending(record.threadId);
      setExpiration(record.id, undefined);
      return { earliestExpiryMovedEarlier: false, overflowed: false };
    }

    deletePending(record.id);
    const earliestExpiryMovedEarlier = setExpiration(record.id, settledRetention(record));
    return {
      earliestExpiryMovedEarlier,
      overflowed: expirations.size - foregroundExpirationCount > maxRetainedDelivered,
    };
  };

  const markUnreadable = (id: string) => {
    if (!pending.has(id)) {
      pending.set(id, null);
    }
  };

  const evictMany = (ids: ReadonlyArray<string>) => {
    let needsRecompute = false;
    for (const id of ids) {
      removeHistory(id);
      deletePending(id);
      const previous = expirations.get(id);
      if (previous !== undefined) {
        if (previous.foregroundLog) foregroundExpirationCount -= 1;
        expirations.delete(id);
        if (previous.expiresAt === earliestExpiry) needsRecompute = true;
      }
    }
    if (needsRecompute) recomputeEarliestExpiry();
  };

  const collectExpired = (nowMs: number): Array<string> => {
    const hasTimeExpired = earliestExpiry !== undefined && nowMs >= earliestExpiry;
    const hasForegroundOverflow = foregroundExpirationCount > maxRetainedDelivered;
    const hasBackgroundOverflow =
      expirations.size - foregroundExpirationCount > maxRetainedDelivered;
    if (!hasTimeExpired && !hasForegroundOverflow && !hasBackgroundOverflow) return [];
    const expiredIds: Array<string> = [];
    const retainedForeground: Array<readonly [string, number]> = [];
    const retainedBackground: Array<readonly [string, number]> = [];
    for (const [id, entry] of expirations) {
      if (entry.expiresAt <= nowMs) {
        expiredIds.push(id);
      } else if (entry.foregroundLog) {
        if (hasForegroundOverflow) retainedForeground.push([id, entry.settledAt]);
      } else if (hasBackgroundOverflow) {
        retainedBackground.push([id, entry.settledAt]);
      }
    }
    for (const retained of [retainedForeground, retainedBackground]) {
      const overflowCount = retained.length - maxRetainedDelivered;
      if (overflowCount > 0) {
        retained.sort((left, right) => left[1] - right[1]);
        for (let i = 0; i < overflowCount; i += 1) {
          expiredIds.push(retained[i]![0]);
        }
      }
    }
    return expiredIds;
  };

  const listForThread = (threadId: ThreadId, nowMs: number): Array<BackgroundJobRecord> => {
    const threadRecords = historyByThread.get(threadId);
    if (threadRecords === undefined) return [];
    const records: Array<BackgroundJobRecord> = [];
    for (const record of threadRecords.values()) {
      if (!isExpiredRecord(record, nowMs)) records.push(record);
    }
    return records
      .toSorted((left, right) => right.startedAt.localeCompare(left.startedAt))
      .slice(0, LIST_MAX_JOBS);
  };

  const pendingIdsForThread = (threadId: ThreadId): Array<string> => {
    const ids: Array<string> = [];
    for (const [id, entry] of pending) {
      if (entry === null || entry.record.threadId === threadId) ids.push(id);
    }
    return ids;
  };

  const pendingWork: BackgroundJobPendingWorkShape = {
    forThread: (threadId) => pendingByThread.get(threadId) ?? EMPTY_TASKS,
    activeThreadIds: () => activeThreadsSnapshot,
  };

  return {
    isKnown: (id) => recordsById.has(id) || expirations.has(id) || pending.has(id),
    hasRecord: (id) => recordsById.has(id) || expirations.has(id),
    hasExpiration: (id) => expirations.has(id),
    getRecord: (id) => recordsById.get(id),
    getPending: (id) => pending.get(id),
    pendingIds: () => [...pending.keys()],
    pendingIdsForThread,
    listForThread,
    upsert,
    markUnreadable,
    deletePending,
    collectExpired,
    evictMany,
    nextExpiryAtMs: () => earliestExpiry,
    pendingWork,
  };
}
