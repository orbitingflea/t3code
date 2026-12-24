import {
  HIDDEN_THREAD_TAG,
  isHiddenThread,
  withHiddenThreadTag,
  withoutHiddenThreadTag,
} from "@t3tools/contracts/fork/sidebarHidden";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";

export function applyOptimisticThreadTag(
  thread: OrchestrationV2ThreadShell,
  input: { readonly tag: string; readonly tagged: boolean },
  now: DateTime.Utc,
): OrchestrationV2ThreadShell {
  const current = thread.tags ?? [];
  const nextTags = input.tagged
    ? current.includes(input.tag)
      ? current
      : [...current, input.tag]
    : current.filter((tag) => tag !== input.tag);
  if (input.tag !== HIDDEN_THREAD_TAG) {
    return { ...thread, tags: nextTags };
  }
  if (input.tagged) {
    return {
      ...thread,
      tags: withHiddenThreadTag(thread.tags),
      pinnedAt: null,
      pinOrderKey: null,
      activeOrderKey: null,
      activeOrderAt: null,
      snoozedAt: null,
      snoozedUntil: null,
    };
  }
  const clearsLegacySettled = thread.settledOverride === "settled";
  return {
    ...thread,
    tags: withoutHiddenThreadTag(thread.tags),
    ...(clearsLegacySettled
      ? { settledOverride: "active" as const, settledAt: null, unsettledAt: now }
      : isHiddenThread(thread)
        ? { unsettledAt: now }
        : {}),
    updatedAt: now,
  };
}

export function unhideOptimisticallyUnsettledThread(
  thread: OrchestrationV2ThreadShell,
  now: DateTime.Utc,
): OrchestrationV2ThreadShell {
  if (!isHiddenThread(thread)) return thread;
  return applyOptimisticThreadTag(thread, { tag: HIDDEN_THREAD_TAG, tagged: false }, now);
}

export function stripHiddenTagFromOptimisticPin(
  thread: OrchestrationV2ThreadShell,
): OrchestrationV2ThreadShell {
  if (!isHiddenThread(thread)) return thread;
  return { ...thread, tags: withoutHiddenThreadTag(thread.tags) };
}

/** Shows hidden threads as settled, for clients whose list has a Settled section but no Hidden one. */
export function createHiddenAsSettledSnapshotAtom(
  snapshotAtom: (environmentId: EnvironmentId) => Atom.Atom<OrchestrationV2ShellSnapshot | null>,
) {
  const settledCopies = new WeakMap<OrchestrationV2ThreadShell, OrchestrationV2ThreadShell>();
  const present = (thread: OrchestrationV2ThreadShell): OrchestrationV2ThreadShell => {
    if (!isHiddenThread(thread) || thread.settledOverride === "settled") return thread;
    let copy = settledCopies.get(thread);
    if (copy === undefined) {
      copy = { ...thread, settledOverride: "settled", settledAt: thread.updatedAt };
      settledCopies.set(thread, copy);
    }
    return copy;
  };
  return Atom.family((environmentId: EnvironmentId) => {
    let source: OrchestrationV2ShellSnapshot["threads"] | undefined;
    let presented: OrchestrationV2ShellSnapshot["threads"] = [];
    return Atom.make((get) => {
      const snapshot = get(snapshotAtom(environmentId));
      if (snapshot === null) return null;
      if (snapshot.threads !== source) {
        source = snapshot.threads;
        presented = source.some(isHiddenThread) ? source.map(present) : source;
      }
      return presented === source ? snapshot : { ...snapshot, threads: presented };
    }).pipe(Atom.withLabel(`hidden-as-settled-snapshot:${environmentId}`));
  });
}
