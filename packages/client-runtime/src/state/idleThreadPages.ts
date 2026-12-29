import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { isEnvironmentViewed, onScreenUseChange } from "../rpc/screenUse.ts";
import { threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { isThreadRunWorking } from "./threadInbox.ts";
import { effectiveSnoozed } from "./threadSettled.ts";

// A long absence can leave many finished threads waiting at once.
const MAX_IDLE_PAGES_PER_UPDATE = 8;

type ListedThread = Pick<EnvironmentThreadShell, "environmentId" | "id" | "settledOverride"> &
  Parameters<typeof isThreadRunWorking>[0] &
  Parameters<typeof effectiveSnoozed>[0];

interface SeenThread {
  readonly environmentId: EnvironmentId;
  readonly working: boolean;
  readonly runId: string | null;
  readonly finished: boolean;
}

const finishedAt = (thread: ListedThread) => thread.latestRun?.completedAt ?? "";

const canSavePage = (thread: ListedThread, now: string) =>
  !isThreadRunWorking(thread) &&
  thread.settledOverride !== "settled" &&
  !effectiveSnoozed(thread, { now });

/**
 * The keys of the listed threads that stopped working since `seen`, and the next `seen`.
 * An environment's first rows are never returned: at launch that is every row. A finished row that
 * joins them later started and finished since, and one that leaves the list keeps its last state.
 */
function threadsThatWentIdle(
  seen: ReadonlyMap<string, SeenThread>,
  threads: ReadonlyArray<ListedThread>,
): {
  readonly seen: ReadonlyMap<string, SeenThread>;
  readonly idle: ReadonlyArray<string>;
} {
  const next = new Map(seen);
  const listed = new Set(Array.from(seen.values(), (thread) => thread.environmentId));
  const idle: string[] = [];
  for (const thread of threads) {
    const key = threadKey({ environmentId: thread.environmentId, threadId: thread.id });
    // A guest request leaves the run going, so its finish must still save the page.
    const working = isThreadRunWorking(thread);
    const runId = thread.latestRun?.runId ?? null;
    const finished = (thread.latestRun?.completedAt ?? null) !== null;
    const previous = seen.get(key);
    next.set(key, { environmentId: thread.environmentId, working, runId, finished });
    if (working) continue;
    // A run can start, or resume from a pause, and finish between two updates.
    const unchanged =
      previous === undefined
        ? !finished || !listed.has(thread.environmentId)
        : !previous.working && previous.runId === runId && previous.finished === finished;
    if (!unchanged) idle.push(key);
  }
  return { seen: next, idle };
}

/**
 * Calls `save` for each listed thread that stopped working, so its latest page is on the device
 * before the user opens it. A save sends the environment a request, and a host that stops when idle
 * counts each request as use, so a save waits until the user views that environment. The newest
 * ones are enough: a thread without a saved page loads it when opened. Returns the stop.
 */
export function startIdleThreadPageSaver(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  /** The rows a thread list can show: no archived rows and no subagents shown under a parent. */
  readonly threadsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly save: (ref: ScopedThreadRef) => void;
}): () => void {
  let seen: ReadonlyMap<string, SeenThread> = new Map();
  let listed: ReadonlyArray<EnvironmentThreadShell> = [];
  const waiting = new Set<string>();
  const saveWaiting = () => {
    if (waiting.size === 0) return;
    // oxlint-disable-next-line effecttsgo/global-date -- Atom subscriptions run outside an Effect runtime
    const now = new Date().toISOString();
    const due: EnvironmentThreadShell[] = [];
    const unlisted = new Set(waiting);
    for (const thread of listed) {
      const key = threadKey({ environmentId: thread.environmentId, threadId: thread.id });
      if (!unlisted.delete(key) || !isEnvironmentViewed(thread.environmentId)) continue;
      waiting.delete(key);
      if (canSavePage(thread, now)) due.push(thread);
    }
    // A thread that left the lists, such as an archived one, has no row to open.
    for (const key of unlisted) waiting.delete(key);
    due.sort((left, right) => finishedAt(right).localeCompare(finishedAt(left)));
    for (const thread of due.slice(0, MAX_IDLE_PAGES_PER_UPDATE)) {
      input.save({ environmentId: thread.environmentId, threadId: thread.id });
    }
  };
  const update = (next: ReadonlyArray<EnvironmentThreadShell>) => {
    // Streaming updates one row at a time, and a row that kept its object is already in `seen`.
    const threads = next.filter((thread, index) => thread !== listed[index]);
    listed = next;
    if (threads.length === 0) return;
    const result = threadsThatWentIdle(seen, threads);
    seen = result.seen;
    for (const key of result.idle) waiting.add(key);
    saveWaiting();
  };
  const stopScreenUse = onScreenUseChange(saveWaiting);
  const stopThreads = input.registry.subscribe(input.threadsAtom, update, { immediate: true });
  return () => {
    stopScreenUse();
    stopThreads();
  };
}
