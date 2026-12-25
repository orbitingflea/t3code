import { mSource, msg, select, part } from "gt-i18n";
import type { M } from "gt-i18n";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadFamily,
  type OrchestrationV2ThreadShell,
  isListedThreadLineage,
  isProviderNativeSubagentThread,
} from "@t3tools/contracts/orchestrationV2";
import { requestOutlivesRun } from "@t3tools/shared/agentAwareness";
import { backgroundWorkNeedsUserAction } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { sameData, sameDataIgnoring } from "./sameData.ts";
import { getShellArrayReplacementIndex, replaceShellArrayAt } from "./shellReducer.ts";

import type { EnvironmentThreadShell, PendingSubagentRequest } from "./models.ts";
import {
  delegatedChildIsWorking,
  presentThreadShell,
  shellRuntime,
  threadFollowsConnection,
  threadRuntimeIsActive,
} from "./models.ts";
import { createListedThreadGroupsCache } from "./threadGroups.ts";
import { hiddenThreadKeys, NO_HIDDEN_THREADS } from "./threadTagFilter.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import type { EnvironmentShellState } from "./shell.ts";
import {
  arrayElementsEqual,
  parseProjectRefCollectionKey,
  parseThreadKey,
  projectRefCollectionKey,
  threadKey,
  threadRefsEqual,
} from "./entities.ts";

const EMPTY_THREADS: ReadonlyArray<OrchestrationV2ThreadShell> = Object.freeze([]);
const EMPTY_SCOPED_THREAD_REFS: ReadonlyArray<ScopedThreadRef> = Object.freeze([]);
const EMPTY_THREAD_INDEX: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> = new Map();
const EMPTY_SUBAGENT_REQUESTS: ReadonlyMap<ThreadId, never> = new Map<ThreadId, never>();
const EMPTY_SIDE_CHATS_BY_PARENT: ReadonlyMap<
  ThreadId,
  ReadonlyArray<OrchestrationV2ThreadShell>
> = new Map();
const EMPTY_THREAD_SHELLS: ReadonlyArray<EnvironmentThreadShell> = Object.freeze([]);
const EMPTY_THREAD_REFS_BY_PROJECT: ReadonlyMap<
  ProjectId,
  ReadonlyArray<ScopedThreadRef>
> = new Map();

function sameShellArray<A>(left: ReadonlyArray<A>, right: ReadonlyArray<A>): boolean {
  if (left === right) return true;
  const idx = getShellArrayReplacementIndex(left, right);
  return idx !== undefined ? left[idx] === right[idx] : arrayElementsEqual(left, right);
}

function sameStringSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left === right) return true;
  if (left.size !== right.size) return false;
  for (const key of left) if (!right.has(key)) return false;
  return true;
}

function sameSubagentRequestInputs(
  a: OrchestrationV2ThreadShell,
  b: OrchestrationV2ThreadShell,
): boolean {
  return (
    a.id === b.id &&
    a.status === b.status &&
    a.activityRunStatus === b.activityRunStatus &&
    a.creationSource === b.creationSource &&
    a.runningSubagentCount === b.runningSubagentCount &&
    sameData(a.latestRunRequestedAt, b.latestRunRequestedAt) &&
    sameData(a.latestRunCompletedAt, b.latestRunCompletedAt) &&
    sameData(a.lineage, b.lineage) &&
    sameData(a.delegatedFrom, b.delegatedFrom) &&
    sameData(a.pendingRuntimeRequest, b.pendingRuntimeRequest) &&
    sameData(a.pendingBackgroundTasks, b.pendingBackgroundTasks)
  );
}

function childParentKey(envId: EnvironmentId, thread: OrchestrationV2ThreadShell): string | null {
  const parent = thread.lineage.parentThreadId;
  if (
    parent !== null &&
    (thread.lineage.relationshipToParent === "subagent" || thread.lineage.sideChat === true)
  ) {
    return threadKey({ environmentId: envId, threadId: parent });
  }
  return thread.delegatedFrom !== undefined ? threadKey(thread.delegatedFrom) : null;
}

function remoteWorkParentKey(
  envId: EnvironmentId,
  thread: OrchestrationV2ThreadShell,
): string | null {
  const parent = thread.delegatedFrom;
  return parent !== undefined &&
    parent.environmentId !== envId &&
    thread.archivedAt === null &&
    delegatedChildIsWorking(thread)
    ? threadKey(parent)
    : null;
}

type MultiEnvDelta =
  | { readonly _tag: "unchanged" }
  | { readonly _tag: "full" }
  | {
      readonly _tag: "single";
      readonly envIndex: number;
      readonly environmentId: EnvironmentId;
      readonly index: number;
      readonly previous: OrchestrationV2ThreadShell;
      readonly next: OrchestrationV2ThreadShell;
    };

function diffMultiEnvThreads(
  prevEnvIds: ReadonlyArray<EnvironmentId> | undefined,
  prevThreads: ReadonlyArray<ReadonlyArray<OrchestrationV2ThreadShell>> | undefined,
  envIds: ReadonlyArray<EnvironmentId>,
  threadsByEnv: ReadonlyArray<ReadonlyArray<OrchestrationV2ThreadShell>>,
): MultiEnvDelta {
  if (!prevEnvIds || !prevThreads || prevEnvIds.length !== envIds.length) return { _tag: "full" };
  let single: Extract<MultiEnvDelta, { readonly _tag: "single" }> | undefined;
  for (let i = 0; i < envIds.length; i += 1) {
    if (prevEnvIds[i] !== envIds[i]) return { _tag: "full" };
    if (prevThreads[i] === threadsByEnv[i]) continue;
    if (single !== undefined) return { _tag: "full" };
    const index = getShellArrayReplacementIndex(prevThreads[i]!, threadsByEnv[i]!);
    if (index === undefined) return { _tag: "full" };
    single = {
      _tag: "single",
      envIndex: i,
      environmentId: envIds[i]!,
      index,
      previous: prevThreads[i]![index]!,
      next: threadsByEnv[i]![index]!,
    };
  }
  return single ?? { _tag: "unchanged" };
}

function indexByShellKey(rows: ReadonlyArray<EnvironmentThreadShell>): Map<string, number> {
  const index = new Map<string, number>();
  for (let i = 0; i < rows.length; i += 1) index.set(shellKey(rows[i]!), i);
  return index;
}

// An async question outlives the subagent's run, but once that run ends the
// parent is no longer waiting on the answer, so it stops counting as input.
// The activity run stays set when a follow-up is queued behind a blocked run;
// older servers omit it, so fall back to the latest run's status.
const isChildRunLive = (thread: Pick<OrchestrationV2ThreadShell, "activityRunStatus" | "status">) =>
  thread.activityRunStatus !== undefined
    ? thread.activityRunStatus !== null
    : thread.status === "preparing" ||
      thread.status === "starting" ||
      thread.status === "running" ||
      thread.status === "waiting";

/**
 * Whether a thread shows under its parent rather than in thread lists: a
 * subagent, a side chat, or a task a linked environment delegated here whose parent the
 * client lists (`delegatedUnderParent`, by thread key). A task whose parent
 * the client cannot list stays in the lists, so its work is never out of reach.
 */
export function isShownUnderParent(
  ref: ScopedThreadRef,
  lineage: OrchestrationV2ThreadShell["lineage"],
  delegatedUnderParent: ReadonlySet<string>,
): boolean {
  return (
    !isListedThreadLineage(lineage) ||
    (delegatedUnderParent.size > 0 && delegatedUnderParent.has(threadKey(ref)))
  );
}

/**
 * Keys of the copies that moved threads left behind, where this client also lists the thread
 * they continue as. The two are one conversation, so lists show only where it continues. A copy
 * whose continuation the client cannot list stays, and opening it follows the move, unless
 * `movedCopyKeysAtom` dropped it because the continuation was archived or deleted.
 */
export function movedThreadCopyKeys(
  threads: ReadonlyArray<
    Pick<EnvironmentThreadShell, "environmentId" | "id"> & {
      readonly handoff?: EnvironmentThreadShell["handoff"];
    }
  >,
): ReadonlySet<string> {
  const departed: Array<{ readonly key: string; readonly continuesAs: string }> = [];
  for (const thread of threads) {
    if (thread.handoff?.state === "departed") {
      departed.push({
        key: threadKey({ environmentId: thread.environmentId, threadId: thread.id }),
        continuesAs: threadKey({
          environmentId: thread.handoff.environmentId,
          threadId: thread.handoff.threadId,
        }),
      });
    }
  }
  if (departed.length === 0) return new Set();
  const listed = new Set(
    threads.map((thread) =>
      threadKey({ environmentId: thread.environmentId, threadId: thread.id }),
    ),
  );
  return new Set(departed.flatMap((copy) => (listed.has(copy.continuesAs) ? [copy.key] : [])));
}

// Subagents, side chats and tasks delegated from a listed parent have no list row,
// so an open one is represented by its nearest listed ancestor. A broken chain
// (missing or archived parent, cycle) resolves to the thread itself, which then matches no row.
export function resolveListedAncestorThreadRef(
  ref: ScopedThreadRef,
  threads: readonly Pick<
    EnvironmentThreadShell,
    "id" | "environmentId" | "lineage" | "delegatedFrom" | "archivedAt"
  >[],
): ScopedThreadRef {
  const findThread = (target: ScopedThreadRef) =>
    threads.find(
      (thread) => thread.id === target.threadId && thread.environmentId === target.environmentId,
    );
  const visited = new Set<string>();
  let current = ref;
  let thread = findThread(current);
  while (thread !== undefined) {
    let parent: ScopedThreadRef;
    if (!isListedThreadLineage(thread.lineage)) {
      if (thread.lineage.parentThreadId === null) return ref;
      parent = { environmentId: thread.environmentId, threadId: thread.lineage.parentThreadId };
    } else if (thread.delegatedFrom != null) {
      parent = {
        environmentId: thread.delegatedFrom.environmentId,
        threadId: thread.delegatedFrom.threadId,
      };
      // Mirrors delegatedUnderParent: a task whose parent is not listed keeps its own row.
      if (findThread(parent)?.archivedAt !== null) return current;
    } else {
      return current;
    }
    if (visited.has(threadKey(current))) return ref;
    visited.add(threadKey(current));
    current = parent;
    thread = findThread(current);
  }
  return ref;
}

const requestOf = (thread: OrchestrationV2ThreadShell): PendingSubagentRequest | null => {
  const kind = thread.pendingRuntimeRequest?.kind;
  if (kind === undefined || kind === "auth_refresh") return null;
  return kind === "user_input" ? "user_input" : "approval";
};

// A wait only the user can end has no card and outlives the child's run; its end wakes the child.
const waitsOnUser = (thread: OrchestrationV2ThreadShell) =>
  backgroundWorkNeedsUserAction(thread.pendingBackgroundTasks ?? []);

/** Provider-native
    subagents ask on their parent, so they are skipped. */
export function subagentRequest(thread: OrchestrationV2ThreadShell): PendingSubagentRequest | null {
  if (
    (thread.lineage.relationshipToParent !== "subagent" && thread.delegatedFrom === undefined) ||
    isProviderNativeSubagentThread(thread)
  ) {
    return null;
  }
  return (
    (isChildRunLive(thread) || requestOutlivesRun(thread) ? requestOf(thread) : null) ??
    (waitsOnUser(thread) ? "user_input" : null)
  );
}

/** A user-only card or wait keeps its mark through roll-ups; clients see it as user_input. */
type RolledUpRequest = PendingSubagentRequest | "user_only_input";

const REQUEST_RANK = { user_input: 0, user_only_input: 1, approval: 2 } as const;

const stronger = <B extends RolledUpRequest | null>(a: RolledUpRequest | null | undefined, b: B) =>
  a == null || (b !== null && REQUEST_RANK[b] > REQUEST_RANK[a]) ? b : a;

const atOrAfter = (at: DateTime.Utc | null | undefined, since: DateTime.Utc) =>
  at != null && DateTime.toEpochMillis(at) >= DateTime.toEpochMillis(since);

// The server wakes an idle parent for its child's question in a later commit, and again when a
// blocking wait on the child ends, unless the user stopped it. Until a run requested after the
// question ends, or a stop after it, the coordinator is still about to answer.
const wakeIsPending = (parent: OrchestrationV2ThreadShell, askedAt: DateTime.Utc) =>
  parent.status === "queued" ||
  !(
    atOrAfter(parent.latestRunRequestedAt, askedAt) ||
    ((parent.status === "interrupted" || parent.status === "cancelled") &&
      atOrAfter(parent.latestRunCompletedAt, askedAt))
  );

const rolledUpRequest = (
  thread: OrchestrationV2ThreadShell,
  request: PendingSubagentRequest | null,
): RolledUpRequest | null =>
  request === "user_input" &&
  (thread.pendingRuntimeRequest?.userOnly === true || waitsOnUser(thread))
    ? "user_only_input"
    : request;

/** A side chat asks its user directly, so questions roll up to the parent as well as approvals. */
function sideChatRequest(thread: OrchestrationV2ThreadShell): PendingSubagentRequest | null {
  if (thread.lineage.sideChat !== true) return null;
  return requestOf(thread) ?? (waitsOnUser(thread) ? "user_input" : null);
}

const asksParent = (thread: OrchestrationV2ThreadShell) =>
  subagentRequest(thread) !== null || sideChatRequest(thread) !== null;

/**
 * The threads to flag for a subagent's live approval, up its
 * subagent chain and through a side chat to its parent. `delegated` are tasks this
 * environment's threads delegated to linked environments, with what each one, or its
 * own subagents, asks.
 */
export function pendingSubagentRequestsByThread(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  delegated: ReadonlyArray<{
    readonly parentThreadId: ThreadId;
    readonly request: RolledUpRequest;
  }> = [],
): ReadonlyMap<ThreadId, RolledUpRequest> {
  const requests = new Map<ThreadId, RolledUpRequest>();
  let byId: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> | undefined;
  const threadOf = (threadId: ThreadId) =>
    (byId ??= new Map(threads.map((thread) => [thread.id, thread] as const))).get(threadId);
  const flag = (firstParentId: ThreadId | null, request: RolledUpRequest, seen: Set<ThreadId>) => {
    let parentId = firstParentId;
    while (parentId !== null && !seen.has(parentId)) {
      seen.add(parentId);
      const parent = threadOf(parentId);
      // A live coordinator can answer child questions; an idle one needs the user.
      if (request === "user_input" && (parent === undefined || isChildRunLive(parent))) return;
      requests.set(parentId, stronger(requests.get(parentId), request));
      parentId =
        parent?.lineage.relationshipToParent === "subagent" || parent?.lineage.sideChat === true
          ? parent.lineage.parentThreadId
          : null;
    }
  };
  for (const child of threads) {
    const parentId = child.lineage.parentThreadId;
    if (child.lineage.sideChat === true) {
      const request = sideChatRequest(child);
      if (parentId !== null && request !== null) {
        requests.set(parentId, stronger(requests.get(parentId), request));
      }
      continue;
    }
    if (child.lineage.relationshipToParent !== "subagent") continue;
    const request = rolledUpRequest(child, subagentRequest(child));
    if (request === null) continue;
    const parent = parentId === null ? undefined : threadOf(parentId);
    const askedAt = child.pendingRuntimeRequest?.createdAt;
    if (
      request === "user_input" &&
      parent !== undefined &&
      askedAt !== undefined &&
      wakeIsPending(parent, askedAt)
    ) {
      continue;
    }
    flag(parentId, request, new Set([child.id]));
  }
  for (const task of delegated) flag(task.parentThreadId, task.request, new Set());
  return requests.size === 0 ? EMPTY_SUBAGENT_REQUESTS : requests;
}

const sameRequests = (
  left: ReadonlyMap<ThreadId, RolledUpRequest>,
  right: ReadonlyMap<ThreadId, RolledUpRequest>,
): boolean => {
  if (left.size !== right.size) return false;
  for (const [threadId, request] of right) {
    if (left.get(threadId) !== request) return false;
  }
  return true;
};

export function childThreadInputsTitle(
  children: ReadonlyArray<Pick<EnvironmentThreadShell, "hasPendingApprovals" | "lineage">>,
  resolve: M = mSource,
): string {
  const approvals = children.filter((child) => child.hasPendingApprovals).length;
  const need = approvals === 0 ? "input" : approvals === children.length ? "approval" : "you";
  const sideChats = children.filter((child) => child.lineage.sideChat === true).length;
  const kind = sideChats === children.length ? "sideChat" : sideChats === 0 ? "subagent" : "thread";
  const count = children.length;
  if (count === 1) {
    return resolve(
      msg`${select(
        { kind },
        {
          sideChat: part`${select(
            { need },
            {
              input: "Side chat needs input",
              approval: "Side chat needs approval",
              other: "Side chat needs you",
            },
          )}`,
          other: part`${select(
            { need },
            {
              input: "Subagent needs input",
              approval: "Subagent needs approval",
              other: "Subagent needs you",
            },
          )}`,
        },
      )}`,
    );
  }
  return resolve(
    msg`${select(
      { kind },
      {
        sideChat: part`${select(
          { need },
          {
            input: part`${{ count: String(count) }} side chats need input`,
            approval: part`${{ count: String(count) }} side chats need approval`,
            other: part`${{ count: String(count) }} side chats need you`,
          },
        )}`,
        subagent: part`${select(
          { need },
          {
            input: part`${{ count: String(count) }} subagents need input`,
            approval: part`${{ count: String(count) }} subagents need approval`,
            other: part`${{ count: String(count) }} subagents need you`,
          },
        )}`,
        other: part`${select(
          { need },
          {
            input: part`${{ count: String(count) }} threads need input`,
            approval: part`${{ count: String(count) }} threads need approval`,
            other: part`${{ count: String(count) }} threads need you`,
          },
        )}`,
      },
    )}`,
  );
}

// Quiet shells hold through recorded opens (which only rank search, read from live
// shells) and, while a run streams, through timestamps, item counts and latest message.
// Only the zero crossing of the counts says whether a running thread has started. Once
// the run stops every other field counts again, so snooze wakes and failure times update.
function sameQuietThreadShell(
  previous: EnvironmentThreadShell,
  next: EnvironmentThreadShell,
): boolean {
  return (
    previous.environmentId === next.environmentId &&
    previous.connectionPhase === next.connectionPhase &&
    previous.pendingSubagentRequest === next.pendingSubagentRequest &&
    previous.remoteWorking === next.remoteWorking &&
    sameQuietThread(previous.source, next.source, threadRuntimeIsActive(next.runtime))
  );
}

// Subscribe to the list once. Keeping its live rows alongside the quiet ones lets us
// skip rows whose last change was an open or a streaming tick.
function quietRows<Row>(
  source: Atom.Atom<ReadonlyArray<Row>>,
  key: (row: Row) => string,
  same: (held: Row, live: Row) => boolean,
) {
  const rows = Atom.make((get) => {
    const live = get(source);
    const previous = Option.getOrNull(get.self<{ live: typeof live; quiet: typeof live }>());
    if (!previous?.live.length) return { live, quiet: live };
    const idx = getShellArrayReplacementIndex(previous.live, live);
    if (idx !== undefined) {
      const held = previous.quiet[idx];
      const row = live[idx]!;
      if (held !== undefined && key(held) === key(row)) {
        return {
          live,
          quiet:
            held === row || same(held, row)
              ? previous.quiet
              : replaceShellArrayAt(previous.quiet, idx, row),
        };
      }
    }
    let byKey: Map<string, Row> | undefined;
    const quiet = live.map((row, index) => {
      let held = previous.quiet[index];
      if (held !== undefined && previous.live[index] === row) return held;
      // A family can insert or remove rows ahead of another family's streaming thread.
      if (held === undefined && byKey === undefined) return row;
      if (held === undefined || key(held) !== key(row)) {
        byKey ??= new Map(previous.quiet.map((item) => [key(item), item]));
        held = byKey.get(key(row));
      }
      return held !== undefined && held !== row && same(held, row) ? held : row;
    });
    return { live, quiet };
  });
  return Atom.make((get) => get(rows).quiet).pipe(Atom.withEquality(sameShellArray<Row>));
}

const shellKey = (thread: EnvironmentThreadShell) =>
  threadKey({ environmentId: thread.environmentId, threadId: thread.id });

const sameQuietThreadShellAndOpens = (
  previous: EnvironmentThreadShell,
  next: EnvironmentThreadShell,
) => sameData(previous.source.opens, next.source.opens) && sameQuietThreadShell(previous, next);

/**
 * A quiet list of its own over `source`. It starts from live rows each time a reader mounts it,
 * so a picker that opens mid-run sorts by current timestamps rather than ones the shared list held.
 * `followOpens` is for a list that ranks by recorded opens, so a pick on another client moves it.
 */
export function quietThreadShellList(
  source: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>,
  options?: { readonly followOpens?: boolean },
) {
  return quietRows(
    source,
    shellKey,
    options?.followOpens === true ? sameQuietThreadShellAndOpens : sameQuietThreadShell,
  );
}

/** The server's side of `sameQuietThreadShell`. `running`: the run of `after` is active. */
export interface ThreadWorkspace {
  readonly projectId: OrchestrationV2ThreadShell["projectId"];
  readonly worktreePath: OrchestrationV2ThreadShell["worktreePath"];
}

const QUIET_IDLE_IGNORED_KEYS: ReadonlySet<string> = new Set(["opens"]);
const QUIET_RUNNING_IGNORED_KEYS: ReadonlySet<string> = new Set([
  "opens",
  "updatedAt",
  "itemCount",
  "visibleItemCount",
  "latestVisibleMessage",
]);

export function sameQuietThread(
  before: OrchestrationV2ThreadShell,
  after: OrchestrationV2ThreadShell,
  running: boolean,
): boolean {
  if (!running) {
    return sameDataIgnoring(before, after, QUIET_IDLE_IGNORED_KEYS);
  }
  return (
    before.itemCount > 0 === after.itemCount > 0 &&
    before.visibleItemCount > 0 === after.visibleItemCount > 0 &&
    sameDataIgnoring(before, after, QUIET_RUNNING_IGNORED_KEYS)
  );
}

const threadShellIndexes = new WeakMap<
  ReadonlyArray<OrchestrationV2ThreadShell>,
  ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>
>();
const presentedThreadShells = new WeakMap<
  OrchestrationV2ThreadShell,
  Map<EnvironmentId, EnvironmentThreadShell>
>();

/**
 * One thread's presented shell row from its environment's snapshot, or null while the snapshot
 * lacks it. The row keeps its identity while the source row is unchanged, whoever reads it.
 */
export function selectThreadShell(
  snapshot: OrchestrationV2ShellSnapshot | null,
  ref: ScopedThreadRef,
): EnvironmentThreadShell | null {
  if (snapshot === null) return null;
  let index = threadShellIndexes.get(snapshot.threads);
  if (index === undefined) {
    index = new Map(snapshot.threads.map((thread) => [thread.id, thread] as const));
    threadShellIndexes.set(snapshot.threads, index);
  }
  const source = index.get(ref.threadId);
  if (source === undefined) return null;
  let byEnvironment = presentedThreadShells.get(source);
  if (byEnvironment === undefined) {
    byEnvironment = new Map();
    presentedThreadShells.set(source, byEnvironment);
  }
  let row = byEnvironment.get(ref.environmentId);
  if (row === undefined) {
    row = presentThreadShell(ref.environmentId, source);
    byEnvironment.set(ref.environmentId, row);
  }
  return row;
}

export function createEnvironmentThreadShellAtoms(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly connectionPhaseAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
  readonly snapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
  /** Whether the environment's shell is live, and the threads it saw removed this generation. */
  readonly shellStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Pick<EnvironmentShellState, "status" | "removedAt">>;
  /** The current shell generation's family read for a thread (`createThreadFamilyAtoms`). */
  readonly threadFamilyAtom: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, unknown>>;
  /** Tags whose threads display lists leave out; null while the filter is off. */
  readonly hiddenThreadTagsAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<string> | null>;
  /** The environment's Thread groups setting. While off, its threads read as having no group. */
  readonly threadGroupsEnabledAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
}) {
  // Point reads and aggregate lists share values without keeping an atom alive
  // for every listed thread. Replaced source objects can be collected.
  const scopedThreads = new WeakMap<
    OrchestrationV2ThreadShell,
    Map<string, EnvironmentThreadShell>
  >();
  const scopedThread = (
    environmentId: EnvironmentId,
    thread: OrchestrationV2ThreadShell,
    subagentRequests: ReadonlyMap<ThreadId, PendingSubagentRequest>,
    connectionPhase: EnvironmentConnectionPhase | undefined,
    remoteWork?: ReadonlySet<string>,
  ) => {
    let byEnvironment = scopedThreads.get(thread);
    if (byEnvironment === undefined) {
      byEnvironment = new Map();
      scopedThreads.set(thread, byEnvironment);
    }
    const request = subagentRequests.get(thread.id) ?? null;
    const remote =
      remoteWork !== undefined &&
      remoteWork.size > 0 &&
      remoteWork.has(threadKey({ environmentId, threadId: thread.id }));
    const key = `${environmentId}:${request ?? ""}:${remote}`;
    let value = byEnvironment.get(key);
    if (value === undefined) {
      const shell = presentThreadShell(environmentId, thread, request);
      // Its own run, background wait or failure outranks work it delegated elsewhere.
      const ownState =
        threadRuntimeIsActive(shell.runtime) ||
        shell.runtime?.status === "idle" ||
        shell.runtime?.status === "failed";
      value = { ...shell, remoteWorking: remote && !ownState };
      byEnvironment.set(key, value);
    }
    // A reconnect flips the phase of every environment at once. Idle rows keep their
    // identity, or each flip rebuilds every list holding them once per row.
    if (connectionPhase === undefined || !threadFollowsConnection(value)) return value;
    const phasedKey = `${key}:${connectionPhase}`;
    let phased = byEnvironment.get(phasedKey);
    if (phased === undefined) {
      phased = { ...value, connectionPhase };
      byEnvironment.set(phasedKey, phased);
    }
    return phased;
  };

  // One copy for each thread, so rows keep their identity between snapshots.
  const ungrouped = new WeakMap<OrchestrationV2ThreadShell, OrchestrationV2ThreadShell>();
  const stripGroup = (thread: OrchestrationV2ThreadShell) => {
    if (!thread.group) return thread;
    let copy = ungrouped.get(thread);
    if (!copy) ungrouped.set(thread, (copy = { ...thread, group: null }));
    return copy;
  };
  const environmentThreadsAtom = Atom.family((environmentId: EnvironmentId) => {
    let prevRaw: ReadonlyArray<OrchestrationV2ThreadShell> | undefined;
    let prevEnabled = true;
    let groupedCount = 0;
    let prevOutput = EMPTY_THREADS;
    return Atom.make((get): ReadonlyArray<OrchestrationV2ThreadShell> => {
      const raw = get(input.snapshotAtom(environmentId))?.threads ?? EMPTY_THREADS;
      const enabled = get(input.threadGroupsEnabledAtom(environmentId));
      let threads = raw;
      if (enabled) {
        groupedCount = 0;
      } else if (prevRaw === raw && !prevEnabled) {
        threads = prevOutput;
      } else {
        const idx =
          prevRaw && !prevEnabled ? getShellArrayReplacementIndex(prevRaw, raw) : undefined;
        if (idx !== undefined) {
          const prevCount = groupedCount;
          groupedCount = prevCount - (prevRaw![idx]!.group ? 1 : 0) + (raw[idx]!.group ? 1 : 0);
          if (groupedCount > 0 || prevCount > 0) {
            threads = replaceShellArrayAt(prevOutput, idx, stripGroup(raw[idx]!));
          }
        } else {
          groupedCount = 0;
          for (const thread of raw) if (thread.group) groupedCount += 1;
          if (groupedCount > 0) threads = raw.map(stripGroup);
        }
      }
      prevRaw = raw;
      prevEnabled = enabled;
      prevOutput = threads;
      // A family changes the list and its visibility filter together. Publish inside
      // the batch so subscribers never see new children with the old hidden keys.
      Atom.batch(() => get.setSelf(threads));
      return threads;
    }).pipe(Atom.withLabel(`environment-threads:${environmentId}`));
  });

  // Shared multi-environment view computing single-thread deltas once per tick.
  interface AllEnvThreads {
    readonly version: number;
    readonly prevVersion: number;
    readonly envIds: ReadonlyArray<EnvironmentId>;
    readonly threadsByEnv: ReadonlyArray<ReadonlyArray<OrchestrationV2ThreadShell>>;
    readonly delta: MultiEnvDelta;
  }
  let nextVersion = 0;
  const allEnvironmentThreadsAtom = Atom.make((get): AllEnvThreads => {
    const prev = Option.getOrNull(get.self<AllEnvThreads>());
    const envIds = Array.from(enabledEnvironmentIds(get(input.catalogValueAtom)));
    const threadsByEnv = envIds.map((id) => get(environmentThreadsAtom(id)));
    const delta = diffMultiEnvThreads(prev?.envIds, prev?.threadsByEnv, envIds, threadsByEnv);
    if (prev !== null && delta._tag === "unchanged") return prev;
    return {
      version: ++nextVersion,
      prevVersion: prev?.version ?? -1,
      envIds,
      threadsByEnv,
      delta,
    };
  }).pipe(Atom.withLabel("environment-all-threads"));

  // Per-environment live index + targeted dispatcher so single-thread updates wake only
  // that thread's row atom instead of every mounted row.
  interface ThreadTracker {
    threads: ReadonlyArray<OrchestrationV2ThreadShell> | undefined;
    byId: Map<ThreadId, OrchestrationV2ThreadShell>;
    readonly watchers: Map<ThreadId, Set<(thread: OrchestrationV2ThreadShell | null) => void>>;
  }
  const trackersByRegistry = new WeakMap<object, Map<EnvironmentId, ThreadTracker>>();
  const environmentThreadDispatchAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ThreadTracker => {
      const threads = get(environmentThreadsAtom(environmentId));
      let byEnv = trackersByRegistry.get(get.registry);
      if (!byEnv) trackersByRegistry.set(get.registry, (byEnv = new Map()));
      let tracker = byEnv.get(environmentId);
      if (!tracker)
        byEnv.set(
          environmentId,
          (tracker = { threads: undefined, byId: new Map(), watchers: new Map() }),
        );
      if (tracker.threads === threads) return tracker;
      const idx = tracker.threads
        ? getShellArrayReplacementIndex(tracker.threads, threads)
        : undefined;
      if (idx !== undefined && tracker.threads![idx]!.id === threads[idx]!.id) {
        const prev = tracker.threads![idx]!;
        const next = threads[idx]!;
        tracker.threads = threads;
        tracker.byId.set(next.id, next);
        const callbacks = prev !== next ? tracker.watchers.get(next.id) : undefined;
        if (callbacks?.size) {
          Atom.batch(() => {
            for (const notify of Array.from(callbacks)) notify(next);
          });
        }
        return tracker;
      }
      const prevById = tracker.byId;
      const nextById = new Map<ThreadId, OrchestrationV2ThreadShell>();
      for (const thread of threads) nextById.set(thread.id, thread);
      tracker.threads = threads;
      tracker.byId = nextById;
      if (tracker.watchers.size > 0) {
        Atom.batch(() => {
          for (const [threadId, callbacks] of tracker.watchers) {
            const next = nextById.get(threadId) ?? null;
            if ((prevById.get(threadId) ?? null) === next) continue;
            for (const notify of Array.from(callbacks)) notify(next);
          }
        });
      }
      return tracker;
    }).pipe(Atom.withLabel(`environment-thread-dispatch:${environmentId}`)),
  );
  const threadSourceAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get): OrchestrationV2ThreadShell | null => {
      const dispatchAtom = environmentThreadDispatchAtom(ref.environmentId);
      get.mount(dispatchAtom);
      const tracker = get.once(dispatchAtom);
      const notify = (next: OrchestrationV2ThreadShell | null) => get.setSelf(next);
      let callbacks = tracker.watchers.get(ref.threadId);
      if (!callbacks) tracker.watchers.set(ref.threadId, (callbacks = new Set()));
      callbacks.add(notify);
      get.addFinalizer(() => {
        const current = tracker.watchers.get(ref.threadId);
        current?.delete(notify);
        if (current?.size === 0) tracker.watchers.delete(ref.threadId);
      });
      return tracker.byId.get(ref.threadId) ?? null;
    }).pipe(Atom.withLabel(`environment-thread-source:${key}`));
  });

  // Parents with a task at work on another connected environment.
  const EMPTY_REMOTE_WORK: ReadonlySet<string> = new Set();
  let previousRemoteWork: ReadonlySet<string> = EMPTY_REMOTE_WORK;
  let remoteWorkVersion = -1;
  let prevRemoteConnected: ReadonlyArray<boolean> | undefined;
  const remoteWorkAtom = Atom.make((get) => {
    const all = get(allEnvironmentThreadsAtom);
    const connected = all.envIds.map((id) => get(input.connectionPhaseAtom(id)) === "connected");
    const sameConnected =
      prevRemoteConnected !== undefined && arrayElementsEqual(prevRemoteConnected, connected);
    prevRemoteConnected = connected;
    const prevVersion = remoteWorkVersion;
    remoteWorkVersion = all.version;
    if (
      sameConnected &&
      (prevVersion === all.version ||
        (prevVersion === all.prevVersion &&
          all.delta._tag === "single" &&
          (!connected[all.delta.envIndex] ||
            remoteWorkParentKey(all.delta.environmentId, all.delta.previous) ===
              remoteWorkParentKey(all.delta.environmentId, all.delta.next))))
    ) {
      return previousRemoteWork;
    }
    let next: Set<string> | undefined;
    for (let i = 0; i < all.envIds.length; i += 1) {
      if (!connected[i]) continue;
      for (const thread of all.threadsByEnv[i]!) {
        const parentKey = remoteWorkParentKey(all.envIds[i]!, thread);
        if (parentKey !== null) (next ??= new Set()).add(parentKey);
      }
    }
    if (next === undefined) return (previousRemoteWork = EMPTY_REMOTE_WORK);
    return sameStringSet(next, previousRemoteWork)
      ? previousRemoteWork
      : (previousRemoteWork = next);
  }).pipe(Atom.withLabel("environment-remote-work"));

  const environmentThreadIndexAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> => {
      const threads = get(environmentThreadsAtom(environmentId));
      if (threads.length === 0) {
        return EMPTY_THREAD_INDEX;
      }
      const index = new Map<ThreadId, OrchestrationV2ThreadShell>();
      for (let i = 0; i < threads.length; i += 1) {
        const thread = threads[i]!;
        index.set(thread.id, thread);
      }
      return index;
    }).pipe(Atom.withLabel(`environment-thread-index:${environmentId}`)),
  );

  // Side chats by parent, built once per change for every parent's row. Without side chats
  // it stays the same empty map, so those rows do no work.
  const environmentSideChatsByParentAtom = Atom.family((environmentId: EnvironmentId) => {
    let previousThreads: ReadonlyArray<OrchestrationV2ThreadShell> | undefined;
    let previous: ReadonlyMap<
      ThreadId,
      ReadonlyArray<OrchestrationV2ThreadShell>
    > = EMPTY_SIDE_CHATS_BY_PARENT;
    return Atom.make((get) => {
      const threads = get(environmentThreadsAtom(environmentId));
      if (previousThreads !== undefined) {
        const replacedIndex = getShellArrayReplacementIndex(previousThreads, threads);
        if (
          replacedIndex !== undefined &&
          previousThreads[replacedIndex]?.lineage.sideChat !== true &&
          threads[replacedIndex]?.lineage.sideChat !== true
        ) {
          previousThreads = threads;
          return previous;
        }
      }
      previousThreads = threads;
      let byParent: Map<ThreadId, OrchestrationV2ThreadShell[]> | undefined;
      for (const thread of threads) {
        const parentId = thread.lineage.parentThreadId;
        if (thread.lineage.sideChat !== true || parentId === null) continue;
        byParent ??= new Map();
        const siblings = byParent.get(parentId);
        if (siblings) siblings.push(thread);
        else byParent.set(parentId, [thread]);
      }
      if (byParent === undefined) {
        previous = EMPTY_SIDE_CHATS_BY_PARENT;
        return previous;
      }
      let sameMap = byParent.size === previous.size;
      for (const [parentId, siblings] of byParent) {
        const prior = previous.get(parentId);
        if (prior !== undefined && prior.length === siblings.length) {
          let sameSiblings = true;
          for (let index = 0; index < prior.length; index += 1) {
            if (prior[index] !== siblings[index]) {
              sameSiblings = false;
              break;
            }
          }
          if (sameSiblings) {
            byParent.set(parentId, prior as OrchestrationV2ThreadShell[]);
            continue;
          }
        }
        sameMap = false;
      }
      if (sameMap) return previous;
      previous = byParent;
      return previous;
    }).pipe(Atom.withLabel(`environment-side-chats-by-parent:${environmentId}`));
  });

  // What an environment's own subagents ask. Kept apart from the tasks other
  // environments run for it, so two environments delegating to each other
  // never read each other's totals.
  const localSubagentRequestsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previousThreads: ReadonlyArray<OrchestrationV2ThreadShell> | undefined;
    let previous: ReadonlyMap<ThreadId, RolledUpRequest> = EMPTY_SUBAGENT_REQUESTS;
    return Atom.make((get) => {
      const threads = get(environmentThreadsAtom(environmentId));
      const idx = previousThreads
        ? getShellArrayReplacementIndex(previousThreads, threads)
        : undefined;
      if (idx !== undefined && sameSubagentRequestInputs(previousThreads![idx]!, threads[idx]!)) {
        previousThreads = threads;
        return previous;
      }
      previousThreads = threads;
      const next = pendingSubagentRequestsByThread(threads);
      if (sameRequests(previous, next)) return previous;
      return (previous = next);
    }).pipe(Atom.withLabel(`environment-local-subagent-requests:${environmentId}`));
  });

  // Flags for environments whose threads delegated tasks, counting what each task
  // or anything it delegated on asks. Each pass settles one more hop of a chain;
  // flags only grow, so environments delegating to each other settle too.
  const EMPTY_DELEGATED_REQUESTS: ReadonlyMap<
    EnvironmentId,
    ReadonlyMap<ThreadId, RolledUpRequest>
  > = new Map();
  let previousDelegatedRequests = EMPTY_DELEGATED_REQUESTS;
  let delegatedRequestsVersion = -1;
  let hadDelegatedTasks = false;
  const delegatedSubagentRequestsAtom = Atom.make((get) => {
    const all = get(allEnvironmentThreadsAtom);
    const prevVersion = delegatedRequestsVersion;
    delegatedRequestsVersion = all.version;
    if (
      prevVersion === all.version ||
      (prevVersion === all.prevVersion &&
        all.delta._tag === "single" &&
        ((!hadDelegatedTasks &&
          all.delta.previous.delegatedFrom === undefined &&
          all.delta.next.delegatedFrom === undefined) ||
          sameSubagentRequestInputs(all.delta.previous, all.delta.next)))
    ) {
      return previousDelegatedRequests;
    }
    const tasksByDelegator = new Map<
      EnvironmentId,
      Array<{
        readonly runsIn: EnvironmentId;
        readonly thread: OrchestrationV2ThreadShell;
        readonly parentThreadId: ThreadId;
      }>
    >();
    for (let i = 0; i < all.envIds.length; i += 1) {
      const runsIn = all.envIds[i]!;
      for (const thread of all.threadsByEnv[i]!) {
        const from = thread.delegatedFrom;
        if (from === undefined || from.environmentId === runsIn) continue;
        const task = { runsIn, thread, parentThreadId: from.threadId };
        const tasks = tasksByDelegator.get(from.environmentId);
        if (tasks === undefined) tasksByDelegator.set(from.environmentId, [task]);
        else tasks.push(task);
      }
    }
    hadDelegatedTasks = tasksByDelegator.size > 0;
    if (tasksByDelegator.size === 0) {
      previousDelegatedRequests = EMPTY_DELEGATED_REQUESTS;
      return previousDelegatedRequests;
    }
    let flags = new Map<EnvironmentId, ReadonlyMap<ThreadId, RolledUpRequest>>();
    const requestsOf = (environmentId: EnvironmentId) =>
      flags.get(environmentId) ?? get(localSubagentRequestsAtom(environmentId));
    for (let changed = true; changed;) {
      changed = false;
      const next = new Map(flags);
      for (const [environmentId, tasks] of tasksByDelegator) {
        const delegated = tasks.flatMap(({ runsIn, thread, parentThreadId }) => {
          const request = stronger(
            requestsOf(runsIn).get(thread.id),
            rolledUpRequest(thread, subagentRequest(thread)),
          );
          return request === null ? [] : [{ parentThreadId, request }];
        });
        if (delegated.length === 0) continue;
        const requests = pendingSubagentRequestsByThread(
          get(environmentThreadsAtom(environmentId)),
          delegated,
        );
        if (sameRequests(requestsOf(environmentId), requests)) continue;
        next.set(environmentId, requests);
        changed = true;
      }
      flags = next;
    }
    if (flags.size === 0) {
      previousDelegatedRequests = EMPTY_DELEGATED_REQUESTS;
      return previousDelegatedRequests;
    }
    if (flags.size === previousDelegatedRequests.size) {
      let unchanged = true;
      for (const [envId, reqs] of flags) {
        const prior = previousDelegatedRequests.get(envId);
        if (prior === undefined || !sameRequests(prior, reqs)) {
          unchanged = false;
          break;
        }
      }
      if (unchanged) return previousDelegatedRequests;
    }
    previousDelegatedRequests = flags;
    return flags;
  }).pipe(Atom.withLabel("environment-delegated-subagent-requests"));

  const pendingSubagentRequestsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlyMap<ThreadId, PendingSubagentRequest> = EMPTY_SUBAGENT_REQUESTS;
    return Atom.make((get) => {
      const rolledUp =
        get(delegatedSubagentRequestsAtom).get(environmentId) ??
        get(localSubagentRequestsAtom(environmentId));
      if (rolledUp.size === 0) {
        previous = EMPTY_SUBAGENT_REQUESTS;
        return previous;
      }
      const next = new Map<ThreadId, PendingSubagentRequest>();
      for (const [threadId, request] of rolledUp) {
        next.set(threadId, request === "user_only_input" ? "user_input" : request);
      }
      if (sameRequests(previous, next)) return previous;
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-pending-subagent-requests:${environmentId}`));
  });

  const environmentThreadRefsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previousThreads: ReadonlyArray<OrchestrationV2ThreadShell> | undefined;
    let previous: ReadonlyArray<ScopedThreadRef> = [];
    return Atom.make((get) => {
      const threads = get(environmentThreadsAtom(environmentId));
      if (previousThreads !== undefined) {
        const replacedIndex = getShellArrayReplacementIndex(previousThreads, threads);
        if (
          replacedIndex !== undefined &&
          previousThreads[replacedIndex]?.id === threads[replacedIndex]?.id
        ) {
          previousThreads = threads;
          return previous;
        }
      }
      previousThreads = threads;
      if (
        previous.length === threads.length &&
        threads.every((thread, index) => previous[index]!.threadId === thread.id)
      ) {
        return previous;
      }
      const next = threads.map((thread) => ({
        environmentId,
        threadId: thread.id,
      }));
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-thread-refs:${environmentId}`));
  });

  const environmentThreadRefsByProjectAtom = Atom.family((environmentId: EnvironmentId) => {
    let previousThreads: ReadonlyArray<OrchestrationV2ThreadShell> | undefined;
    let previous: ReadonlyMap<
      ProjectId,
      ReadonlyArray<ScopedThreadRef>
    > = EMPTY_THREAD_REFS_BY_PROJECT;
    return Atom.make((get) => {
      const threads = get(environmentThreadsAtom(environmentId));
      if (previousThreads !== undefined) {
        const replacedIndex = getShellArrayReplacementIndex(previousThreads, threads);
        if (
          replacedIndex !== undefined &&
          previousThreads[replacedIndex]?.id === threads[replacedIndex]?.id &&
          previousThreads[replacedIndex]?.projectId === threads[replacedIndex]?.projectId
        ) {
          previousThreads = threads;
          return previous;
        }
      }
      previousThreads = threads;
      const grouped = new Map<ProjectId, ScopedThreadRef[]>();
      for (const thread of threads) {
        const refs = grouped.get(thread.projectId);
        const ref = { environmentId, threadId: thread.id };
        if (refs === undefined) {
          grouped.set(thread.projectId, [ref]);
        } else {
          refs.push(ref);
        }
      }
      if (grouped.size === 0) {
        previous = EMPTY_THREAD_REFS_BY_PROJECT;
        return previous;
      }
      const next = new Map<ProjectId, ReadonlyArray<ScopedThreadRef>>();
      for (const [projectId, refs] of grouped) {
        const previousRefs = previous.get(projectId);
        next.set(
          projectId,
          previousRefs !== undefined && threadRefsEqual(previousRefs, refs) ? previousRefs : refs,
        );
      }
      if (next.size === previous.size) {
        const previousEntries = previous.entries();
        let unchanged = true;
        for (const [projectId, refs] of next) {
          const priorEntry = previousEntries.next().value;
          if (priorEntry === undefined || priorEntry[0] !== projectId || priorEntry[1] !== refs) {
            unchanged = false;
            break;
          }
        }
        if (unchanged) return previous;
      }
      previous = next;
      return previous;
    }).pipe(Atom.withLabel(`environment-thread-refs-by-project:${environmentId}`));
  });

  // A removed environment's snapshot outlives it while a screen still reads it.
  const environmentRemovedAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const catalog = get(input.catalogValueAtom);
      return catalog.isReady && !catalog.entries.has(environmentId);
    }).pipe(Atom.withLabel(`environment-removed:${environmentId}`)),
  );

  const threadShellAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) => {
      if (get(environmentRemovedAtom(ref.environmentId))) return null;
      const source = get(threadSourceAtomFamily(key));
      return source === null
        ? null
        : scopedThread(
            ref.environmentId,
            source,
            get(pendingSubagentRequestsAtom(ref.environmentId)),
            get(input.connectionPhaseAtom(ref.environmentId)),
            get(remoteWorkAtom),
          );
    }).pipe(Atom.withLabel(`environment-thread-shell:${key}`));
  });

  // Keeps the previous shell while only recorded opens or (during a run) streaming
  // ticks changed; anything that needs live opens or counts reads threadShellAtom.
  const quietThreadShellAtomFamily = Atom.family((key: string) => {
    let previous: EnvironmentThreadShell | null = null;
    return Atom.make((get) => {
      const next = get(threadShellAtomFamily(key));
      if (previous !== null && next !== null && sameQuietThreadShell(previous, next)) {
        return previous;
      }
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-quiet-thread-shell:${key}`));
  });

  // Workspace pickers read only where the thread's files live, so runs, visits and
  // status changes leave them alone.
  const threadWorkspaceAtomFamily = Atom.family((key: string) => {
    let previous: ThreadWorkspace | null = null;
    return Atom.make((get) => {
      const shell = get(threadShellAtomFamily(key));
      if (shell === null) return (previous = null);
      if (previous?.projectId === shell.projectId && previous.worktreePath === shell.worktreePath) {
        return previous;
      }
      previous = { projectId: shell.projectId, worktreePath: shell.worktreePath };
      return previous;
    }).pipe(Atom.withLabel(`environment-thread-workspace:${key}`));
  });

  const environmentHasChildInputsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previousThreads: ReadonlyArray<OrchestrationV2ThreadShell> | undefined;
    let askingCount = 0;
    return Atom.make((get) => {
      const threads = get(environmentThreadsAtom(environmentId));
      const idx = previousThreads
        ? getShellArrayReplacementIndex(previousThreads, threads)
        : undefined;
      if (idx !== undefined) {
        askingCount +=
          (asksParent(threads[idx]!) ? 1 : 0) - (asksParent(previousThreads![idx]!) ? 1 : 0);
      } else {
        askingCount = 0;
        for (const thread of threads) if (asksParent(thread)) askingCount += 1;
      }
      previousThreads = threads;
      return askingCount > 0;
    }).pipe(Atom.withLabel(`environment-has-child-inputs:${environmentId}`));
  });

  const hasChildThreadInputsAtom = Atom.make((get) => {
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      if (get(environmentHasChildInputsAtom(environmentId))) return true;
    }
    return false;
  }).pipe(Atom.withLabel("environment-has-child-thread-inputs"));

  const EMPTY_CHILDREN_BY_PARENT: ReadonlyMap<
    string,
    ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly thread: OrchestrationV2ThreadShell;
    }>
  > = new Map();
  let previousChildrenByParent = EMPTY_CHILDREN_BY_PARENT;
  let childrenByParentVersion = -1;
  const childrenByParentKeyAtom = Atom.make((get) => {
    const all = get(allEnvironmentThreadsAtom);
    const prevVersion = childrenByParentVersion;
    childrenByParentVersion = all.version;
    if (prevVersion === all.version) return previousChildrenByParent;
    if (prevVersion === all.prevVersion && all.delta._tag === "single") {
      const prevParent = childParentKey(all.delta.environmentId, all.delta.previous);
      const nextParent = childParentKey(all.delta.environmentId, all.delta.next);
      if (
        (prevParent === null && nextParent === null) ||
        (prevParent === nextParent &&
          all.delta.previous.title === all.delta.next.title &&
          sameSubagentRequestInputs(all.delta.previous, all.delta.next))
      ) {
        return previousChildrenByParent;
      }
    }
    const children = new Map<
      string,
      Array<{ readonly environmentId: EnvironmentId; readonly thread: OrchestrationV2ThreadShell }>
    >();
    for (let i = 0; i < all.envIds.length; i += 1) {
      const environmentId = all.envIds[i]!;
      for (const thread of all.threadsByEnv[i]!) {
        const parentKey = childParentKey(environmentId, thread);
        if (parentKey === null) continue;
        const siblings = children.get(parentKey);
        if (siblings) siblings.push({ environmentId, thread });
        else children.set(parentKey, [{ environmentId, thread }]);
      }
    }
    return (previousChildrenByParent = children.size === 0 ? EMPTY_CHILDREN_BY_PARENT : children);
  }).pipe(Atom.withLabel("environment-children-by-parent-key"));

  // Child approvals and questions are hidden with their sidebar rows. Read their
  // shell summaries, without subscribing to every child transcript. A task
  // delegated to a linked environment is a child too, with its own subagents.
  const childThreadInputsAtomFamily = Atom.family((key: string) => {
    let previous: ReadonlyArray<EnvironmentThreadShell> = [];
    return Atom.make((get) => {
      if (!get(hasChildThreadInputsAtom)) {
        if (previous.length !== 0) previous = [];
        return previous;
      }
      const children = get(childrenByParentKeyAtom);
      const seen = new Set<string>([key]);
      const pending = [key];
      const next: EnvironmentThreadShell[] = [];
      for (const parent of pending) {
        for (const { environmentId, thread } of children.get(parent) ?? []) {
          const childKey = threadKey({ environmentId, threadId: thread.id });
          if (seen.has(childKey)) continue;
          seen.add(childKey);
          pending.push(childKey);
          if (asksParent(thread)) {
            next.push(
              scopedThread(
                environmentId,
                thread,
                get(pendingSubagentRequestsAtom(environmentId)),
                get(input.connectionPhaseAtom(environmentId)),
              ),
            );
          }
        }
      }
      // Indicators read only ids, titles and the request kind, so other shell
      // updates keep the old array.
      if (
        previous.length === next.length &&
        previous.every(
          (thread, index) =>
            thread.environmentId === next[index]?.environmentId &&
            thread.id === next[index]?.id &&
            thread.title === next[index]?.title &&
            thread.hasPendingApprovals === next[index]?.hasPendingApprovals,
        )
      ) {
        return previous;
      }
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-child-thread-inputs:${key}`));
  });

  // A parent's side chats. Rows read only ids, titles and whether one needs the user, so
  // streaming updates keep the old array.
  const sideChatsAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    let previous = EMPTY_THREAD_SHELLS;
    return Atom.make((get) => {
      const sideChats = get(environmentSideChatsByParentAtom(ref.environmentId)).get(ref.threadId);
      if (sideChats === undefined) {
        previous = EMPTY_THREAD_SHELLS;
        return previous;
      }
      const subagentRequests = get(pendingSubagentRequestsAtom(ref.environmentId));
      const next = sideChats.map((thread) =>
        scopedThread(
          ref.environmentId,
          thread,
          subagentRequests,
          get(input.connectionPhaseAtom(ref.environmentId)),
        ),
      );
      if (
        previous.length === next.length &&
        previous.every(
          (thread, index) =>
            thread.id === next[index]?.id &&
            thread.title === next[index]?.title &&
            thread.hasPendingApprovals === next[index]?.hasPendingApprovals &&
            thread.hasPendingUserInput === next[index]?.hasPendingUserInput &&
            thread.pendingGuestMessageCount === next[index]?.pendingGuestMessageCount &&
            thread.pendingSubagentRequest === next[index]?.pendingSubagentRequest,
        )
      ) {
        return previous;
      }
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-side-chats:${key}`));
  });

  interface AllScopedEnvInputs {
    readonly all: AllEnvThreads;
    readonly scopeVersion: number;
    readonly remote: ReadonlySet<string>;
    readonly requests: ReadonlyArray<ReadonlyMap<ThreadId, PendingSubagentRequest>>;
    readonly phases: ReadonlyArray<EnvironmentConnectionPhase | undefined>;
  }
  const allScopedEnvInputsAtom = Atom.make((get): AllScopedEnvInputs => {
    const prev = Option.getOrNull(get.self<AllScopedEnvInputs>());
    const all = get(allEnvironmentThreadsAtom);
    const remote = get(remoteWorkAtom);
    const requests = all.envIds.map((id) => get(pendingSubagentRequestsAtom(id)));
    const phases = all.envIds.map((id) => get(input.connectionPhaseAtom(id)));
    const sameScope =
      prev !== null &&
      prev.remote === remote &&
      arrayElementsEqual(prev.requests, requests) &&
      arrayElementsEqual(prev.phases, phases);
    return {
      all,
      scopeVersion: sameScope ? prev.scopeVersion : ++nextVersion,
      remote,
      requests,
      phases,
    };
  }).pipe(Atom.withLabel("environment-all-scoped-inputs"));

  const threadShellsForProjectRefsAtomFamily = Atom.family((key: string) => {
    const projectRefs = parseProjectRefCollectionKey(key);
    const projectIdsByEnv = new Map<EnvironmentId, Set<ProjectId>>();
    for (const projectRef of projectRefs) {
      let ids = projectIdsByEnv.get(projectRef.environmentId);
      if (!ids) projectIdsByEnv.set(projectRef.environmentId, (ids = new Set()));
      ids.add(projectRef.projectId);
    }
    const trackedEnvIds = Array.from(projectIdsByEnv.keys());
    let previous: ReadonlyArray<EnvironmentThreadShell> = [];
    let prevVersion = -1;
    let prevScopeVersion = -1;
    return Atom.make((get) => {
      const { all, scopeVersion, remote } = get(allScopedEnvInputsAtom);
      const lastVersion = prevVersion;
      const lastScope = prevScopeVersion;
      prevVersion = all.version;
      prevScopeVersion = scopeVersion;
      if (
        lastScope === scopeVersion &&
        trackedEnvIds.every((id) => all.envIds.includes(id)) &&
        (lastVersion === all.version ||
          (lastVersion === all.prevVersion &&
            all.delta._tag === "single" &&
            !projectIdsByEnv.get(all.delta.environmentId)?.has(all.delta.previous.projectId) &&
            !projectIdsByEnv.get(all.delta.environmentId)?.has(all.delta.next.projectId)))
      ) {
        return previous;
      }
      const next: EnvironmentThreadShell[] = [];
      const seen = new Set<string>();
      for (const projectRef of projectRefs) {
        const refs =
          get(environmentThreadRefsByProjectAtom(projectRef.environmentId)).get(
            projectRef.projectId,
          ) ?? EMPTY_SCOPED_THREAD_REFS;
        if (refs.length === 0) continue;
        const threads = get(environmentThreadDispatchAtom(projectRef.environmentId)).byId;
        const subagentRequests = get(pendingSubagentRequestsAtom(projectRef.environmentId));
        const connectionPhase = get(input.connectionPhaseAtom(projectRef.environmentId));
        for (const ref of refs) {
          const refKey = threadKey(ref);
          if (seen.has(refKey)) continue;
          seen.add(refKey);
          const thread = threads.get(ref.threadId);
          if (thread !== undefined) {
            next.push(
              scopedThread(ref.environmentId, thread, subagentRequests, connectionPhase, remote),
            );
          }
        }
      }
      return arrayElementsEqual(previous, next) ? previous : (previous = next);
    }).pipe(Atom.withLabel(`environment-thread-shells-for-projects:${key}`));
  });

  let previousThreadRefs: ReadonlyArray<ScopedThreadRef> = [];
  const threadRefsAtom = Atom.make((get) => {
    const refs: ScopedThreadRef[] = [];
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      refs.push(...get(environmentThreadRefsAtom(environmentId)));
    }
    if (threadRefsEqual(previousThreadRefs, refs)) {
      return previousThreadRefs;
    }
    previousThreadRefs = refs;
    return refs;
  }).pipe(Atom.withLabel("environment-thread-refs"));

  let threadShellsVersion = -1;
  let threadShellsScopeVersion = -1;
  let previousThreadShells = EMPTY_THREAD_SHELLS;
  const threadShellsAtom = Atom.make((get): ReadonlyArray<EnvironmentThreadShell> => {
    const { all, scopeVersion, remote, requests, phases } = get(allScopedEnvInputsAtom);
    const lastVersion = threadShellsVersion;
    const lastScope = threadShellsScopeVersion;
    threadShellsVersion = all.version;
    threadShellsScopeVersion = scopeVersion;
    if (lastScope === scopeVersion) {
      if (lastVersion === all.version) return previousThreadShells;
      if (lastVersion === all.prevVersion && all.delta._tag === "single") {
        let offset = 0;
        for (let i = 0; i < all.delta.envIndex; i += 1) offset += all.threadsByEnv[i]!.length;
        const outIndex = offset + all.delta.index;
        const nextRow = scopedThread(
          all.delta.environmentId,
          all.delta.next,
          requests[all.delta.envIndex]!,
          phases[all.delta.envIndex],
          remote,
        );
        return previousThreadShells[outIndex] === nextRow
          ? previousThreadShells
          : (previousThreadShells = replaceShellArrayAt(previousThreadShells, outIndex, nextRow));
      }
    }
    const next: EnvironmentThreadShell[] = [];
    for (let i = 0; i < all.envIds.length; i += 1) {
      for (const thread of all.threadsByEnv[i]!) {
        next.push(scopedThread(all.envIds[i]!, thread, requests[i]!, phases[i], remote));
      }
    }
    return (previousThreadShells = next);
  }).pipe(
    Atom.withEquality(sameShellArray<EnvironmentThreadShell>),
    Atom.withLabel("environment-thread-shell-list"),
  );

  // Point reads and threadShellsAtom stay complete, so code that asks whether a thread
  // exists (outboxes, drafts, removals) never mistakes a hidden thread for a missing one.
  let previousHiddenThreadKeys: ReadonlySet<string> = NO_HIDDEN_THREADS;
  let hiddenKeysVersion = -1;
  let previousHiddenTags: ReadonlyArray<ReadonlyArray<string> | null> | undefined;
  const hiddenThreadKeysAtom = Atom.make((get) => {
    const envIds = Array.from(enabledEnvironmentIds(get(input.catalogValueAtom)));
    const hiddenTags = envIds.map((id) => get(input.hiddenThreadTagsAtom(id)));
    // Read shells only while some environment hides tags, so streaming ticks cost nothing otherwise.
    if (!hiddenTags.some((tags) => tags !== null)) {
      hiddenKeysVersion = -1;
      previousHiddenTags = undefined;
      return (previousHiddenThreadKeys = NO_HIDDEN_THREADS);
    }
    const all = get(allEnvironmentThreadsAtom);
    const tagsUnchanged =
      previousHiddenTags !== undefined && arrayElementsEqual(previousHiddenTags, hiddenTags);
    previousHiddenTags = hiddenTags;
    const lastVersion = hiddenKeysVersion;
    hiddenKeysVersion = all.version;
    if (
      tagsUnchanged &&
      (lastVersion === all.version ||
        (lastVersion === all.prevVersion &&
          all.delta._tag === "single" &&
          all.delta.previous.id === all.delta.next.id &&
          sameData(all.delta.previous.tags, all.delta.next.tags) &&
          sameData(all.delta.previous.lineage, all.delta.next.lineage) &&
          sameData(all.delta.previous.delegatedFrom, all.delta.next.delegatedFrom)))
    ) {
      return previousHiddenThreadKeys;
    }
    const next = hiddenThreadKeys(
      all.envIds.map((environmentId, i) => ({
        environmentId,
        hiddenTags: hiddenTags[i]!,
        threads: all.threadsByEnv[i]!,
      })),
    );
    return sameStringSet(next, previousHiddenThreadKeys)
      ? previousHiddenThreadKeys
      : (previousHiddenThreadKeys = next);
  }).pipe(Atom.withLabel("environment-hidden-thread-keys"));

  // A copy whose continuation is listed is left to `movedThreadCopyKeys`, which honours scopes.
  // Shells leave out older settled threads, so a missing continuation hides its copy only while
  // the destination is live and either removed it this generation or reads its family without
  // it. Otherwise the copy stays listed, so the conversation stays reachable.
  const continuationGoneAtom = Atom.family((key: string) => {
    const { environmentId, threadId } = parseThreadKey(key);
    return Atom.make((get) => {
      const shell = get(input.shellStateAtom(environmentId));
      if (shell.status !== "live") return false;
      if (shell.removedAt.has(threadId)) return true;
      const family = get(input.threadFamilyAtom(environmentId, threadId));
      return (
        !family.waiting &&
        AsyncResult.isSuccess(family) &&
        !family.value.threads.some((thread) => thread.id === threadId)
      );
    });
  });
  let previousMovedCopyKeys: ReadonlySet<string> = NO_HIDDEN_THREADS;
  let movedCopyVersion = -1;
  let hasDepartedHandoffs = false;
  const movedCopyKeysAtom = Atom.make((get) => {
    const all = get(allEnvironmentThreadsAtom);
    const lastVersion = movedCopyVersion;
    movedCopyVersion = all.version;
    if (
      !hasDepartedHandoffs &&
      (lastVersion === all.version ||
        (lastVersion === all.prevVersion &&
          all.delta._tag === "single" &&
          all.delta.previous.handoff?.state !== "departed" &&
          all.delta.next.handoff?.state !== "departed"))
    ) {
      return previousMovedCopyKeys;
    }
    const next = new Set<string>();
    const enabled = new Set(all.envIds);
    hasDepartedHandoffs = false;
    for (let i = 0; i < all.envIds.length; i += 1) {
      const environmentId = all.envIds[i]!;
      for (const thread of all.threadsByEnv[i]!) {
        const handoff = thread.handoff;
        if (handoff?.state !== "departed") continue;
        hasDepartedHandoffs = true;
        if (
          enabled.has(handoff.environmentId) &&
          !get(environmentThreadDispatchAtom(handoff.environmentId)).byId.has(handoff.threadId) &&
          get(
            continuationGoneAtom(
              threadKey({ environmentId: handoff.environmentId, threadId: handoff.threadId }),
            ),
          )
        ) {
          next.add(threadKey({ environmentId, threadId: thread.id }));
        }
      }
    }
    return sameStringSet(next, previousMovedCopyKeys)
      ? previousMovedCopyKeys
      : (previousMovedCopyKeys = next);
  }).pipe(Atom.withLabel("environment-moved-copy-keys"));

  const anyEnvironmentHidingAtom = Atom.make((get) =>
    Array.from(enabledEnvironmentIds(get(input.catalogValueAtom))).some(
      (environmentId) => get(input.hiddenThreadTagsAtom(environmentId)) !== null,
    ),
  ).pipe(Atom.withLabel("environment-any-hiding-thread-tags"));

  /**
   * threadShellsAtom without the threads the tag filter hides or moved copies whose continuation
   * was archived or deleted, for pickers and palettes.
   */
  let visiblePrevThreads: ReadonlyArray<EnvironmentThreadShell> | undefined;
  let visiblePrevHidden: ReadonlySet<string> | undefined;
  let visiblePrevMoved: ReadonlySet<string> | undefined;
  let visibleOutput = EMPTY_THREAD_SHELLS;
  let visibleKeyIndex: Map<string, number> | undefined;
  const visibleThreadShellsAtom = Atom.make((get) => {
    const threads = get(threadShellsAtom);
    const hidden = get(hiddenThreadKeysAtom);
    const movedCopies = get(movedCopyKeysAtom);
    if (hidden.size === 0 && movedCopies.size === 0) {
      visiblePrevThreads = undefined;
      visibleKeyIndex = undefined;
      return (visibleOutput = threads);
    }
    const idx =
      visiblePrevThreads && visiblePrevHidden === hidden && visiblePrevMoved === movedCopies
        ? getShellArrayReplacementIndex(visiblePrevThreads, threads)
        : undefined;
    if (idx !== undefined && shellKey(visiblePrevThreads![idx]!) === shellKey(threads[idx]!)) {
      visiblePrevThreads = threads;
      const outIndex = (visibleKeyIndex ??= indexByShellKey(visibleOutput)).get(
        shellKey(threads[idx]!),
      );
      return outIndex === undefined
        ? visibleOutput
        : (visibleOutput = replaceShellArrayAt(visibleOutput, outIndex, threads[idx]!));
    }
    visiblePrevThreads = threads;
    visiblePrevHidden = hidden;
    visiblePrevMoved = movedCopies;
    visibleKeyIndex = undefined;
    return (visibleOutput = threads.filter((thread) => {
      const key = shellKey(thread);
      return !hidden.has(key) && !movedCopies.has(key);
    }));
  }).pipe(
    Atom.withEquality(sameShellArray<EnvironmentThreadShell>),
    Atom.withLabel("environment-visible-thread-shell-list"),
  );

  const quietThreadShellsAtom = quietRows(
    visibleThreadShellsAtom,
    shellKey,
    sameQuietThreadShell,
  ).pipe(Atom.withLabel("environment-quiet-thread-shell-list"));

  let previousDelegatedUnderParent: ReadonlySet<string> = new Set();
  let delegatedUnderParentVersion = -1;
  let hadDelegatedUnderParent = false;
  const delegatedUnderParentAtom = Atom.make((get) => {
    const all = get(allEnvironmentThreadsAtom);
    const lastVersion = delegatedUnderParentVersion;
    delegatedUnderParentVersion = all.version;
    if (
      lastVersion === all.version ||
      (lastVersion === all.prevVersion &&
        all.delta._tag === "single" &&
        all.delta.previous.delegatedFrom === undefined &&
        all.delta.next.delegatedFrom === undefined &&
        (!hadDelegatedUnderParent ||
          (all.delta.previous.id === all.delta.next.id &&
            (all.delta.previous.archivedAt === null) === (all.delta.next.archivedAt === null))))
    ) {
      return previousDelegatedUnderParent;
    }
    const environmentIds = new Set(all.envIds);
    const next = new Set<string>();
    hadDelegatedUnderParent = false;
    for (let i = 0; i < all.envIds.length; i += 1) {
      const environmentId = all.envIds[i]!;
      for (const thread of all.threadsByEnv[i]!) {
        const parent = thread.delegatedFrom;
        if (parent === undefined) continue;
        hadDelegatedUnderParent = true;
        if (
          environmentIds.has(parent.environmentId) &&
          // An archived parent leaves navigation; its task there stays listed on its own.
          get(environmentThreadDispatchAtom(parent.environmentId)).byId.get(parent.threadId)
            ?.archivedAt === null
        ) {
          next.add(threadKey({ environmentId, threadId: thread.id }));
        }
      }
    }
    return sameStringSet(next, previousDelegatedUnderParent)
      ? previousDelegatedUnderParent
      : (previousDelegatedUnderParent = next);
  }).pipe(Atom.withLabel("environment-delegated-under-parent"));

  // Lists that arrange threads read navigationThreadShellsAtom; search paths read
  // liveNavigationThreadShellsAtom so open recency stays current while searching.
  let navVersion = -1;
  let navScopeVersion = -1;
  let navUnderParent: ReadonlySet<string> | undefined;
  let navHidden: ReadonlySet<string> | undefined;
  let navLiveDest: ReadonlySet<string> | undefined;
  let navKeyIndex: Map<string, number> | undefined;
  let navOutput = EMPTY_THREAD_SHELLS;
  const liveNavigationThreadShellsAtom = Atom.make((get): ReadonlyArray<EnvironmentThreadShell> => {
    const { all, scopeVersion, remote, requests, phases } = get(allScopedEnvInputsAtom);
    const underParent = get(delegatedUnderParentAtom);
    const hidden = get(hiddenThreadKeysAtom);
    const liveDestinationCopies = get(movedCopyKeysAtom);
    const sameInputs =
      navScopeVersion === scopeVersion &&
      navUnderParent === underParent &&
      navHidden === hidden &&
      navLiveDest === liveDestinationCopies;
    navScopeVersion = scopeVersion;
    navUnderParent = underParent;
    navHidden = hidden;
    navLiveDest = liveDestinationCopies;
    const lastVersion = navVersion;
    navVersion = all.version;
    if (sameInputs) {
      if (lastVersion === all.version) return navOutput;
      if (
        lastVersion === all.prevVersion &&
        all.delta._tag === "single" &&
        all.delta.previous.id === all.delta.next.id &&
        (all.delta.previous.archivedAt === null) === (all.delta.next.archivedAt === null) &&
        isListedThreadLineage(all.delta.previous.lineage) ===
          isListedThreadLineage(all.delta.next.lineage) &&
        all.delta.previous.handoff?.state !== "departed" &&
        all.delta.next.handoff?.state !== "departed"
      ) {
        const outIndex = (navKeyIndex ??= indexByShellKey(navOutput)).get(
          threadKey({ environmentId: all.delta.environmentId, threadId: all.delta.next.id }),
        );
        if (outIndex === undefined) return navOutput;
        const nextRow = scopedThread(
          all.delta.environmentId,
          all.delta.next,
          requests[all.delta.envIndex]!,
          phases[all.delta.envIndex],
          remote,
        );
        return navOutput[outIndex] === nextRow
          ? navOutput
          : (navOutput = replaceShellArrayAt(navOutput, outIndex, nextRow));
      }
    }
    const next: EnvironmentThreadShell[] = [];
    for (let i = 0; i < all.envIds.length; i += 1) {
      const environmentId = all.envIds[i]!;
      for (const thread of all.threadsByEnv[i]!) {
        const key = threadKey({ environmentId, threadId: thread.id });
        if (
          thread.archivedAt !== null ||
          isShownUnderParent({ environmentId, threadId: thread.id }, thread.lineage, underParent) ||
          (hidden.size > 0 && hidden.has(key)) ||
          (liveDestinationCopies.size > 0 && liveDestinationCopies.has(key))
        ) {
          continue;
        }
        next.push(scopedThread(environmentId, thread, requests[i]!, phases[i], remote));
      }
    }
    const movedCopies = movedThreadCopyKeys(next);
    if (movedCopies.size > 0) {
      const listed = next.filter(
        (thread) =>
          !movedCopies.has(threadKey({ environmentId: thread.environmentId, threadId: thread.id })),
      );
      next.length = 0;
      next.push(...listed);
    }
    navKeyIndex = undefined;
    return (navOutput = next);
  }).pipe(
    Atom.withEquality(sameShellArray<EnvironmentThreadShell>),
    Atom.withLabel("environment-live-navigation-thread-shells"),
  );

  const navigationThreadShellsAtom = quietRows(
    liveNavigationThreadShellsAtom,
    shellKey,
    sameQuietThreadShell,
  ).pipe(Atom.withLabel("environment-navigation-thread-shells"));

  // Hidden members (including older subagents with a group) must not keep a settled group in pickers.
  const readListedGroups = createListedThreadGroupsCache();
  const listedThreadGroupsAtom = Atom.make((get) =>
    readListedGroups(get(navigationThreadShellsAtom)),
  );

  // Quiet subagent children grouped by parent thread; suppresses streaming ticks on running subagents.
  const subagentChildrenByParentAtomFamily = Atom.family((environmentId: EnvironmentId) => {
    const quietThreads = quietRows(
      environmentThreadsAtom(environmentId),
      (thread) => thread.id,
      (before, after) => sameQuietThread(before, after, threadRuntimeIsActive(shellRuntime(after))),
    );
    const grouped = Atom.make((get) => {
      const next = new Map<ThreadId, OrchestrationV2ThreadShell[]>();
      for (const thread of get(quietThreads)) {
        if (thread.lineage.relationshipToParent !== "subagent") continue;
        if (thread.lineage.sideChat === true) continue;
        const parentId = thread.lineage.parentThreadId;
        if (parentId === null || parentId === thread.id) continue;
        const existing = next.get(parentId);
        if (existing) existing.push(thread);
        else next.set(parentId, [thread]);
      }
      return next;
    });
    return Atom.withEquality(grouped, (previous, next) => {
      if (previous === next) return true;
      if (next.size !== previous.size) return false;
      for (const [parentId, children] of next) {
        const prevChildren = previous.get(parentId);
        if (prevChildren === undefined || !arrayElementsEqual(prevChildren, children)) return false;
      }
      return true;
    }).pipe(Atom.withLabel(`environment-subagent-children-by-parent:${environmentId}`));
  });

  // Descendant subagent shells under a thread (direct children and nested sub-subagents).
  const descendantSubagentsAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) => {
      const childrenByParent = get(subagentChildrenByParentAtomFamily(ref.environmentId));
      if (!childrenByParent.has(ref.threadId)) return EMPTY_THREADS;
      const seen = new Set<ThreadId>([ref.threadId]);
      const queue: ThreadId[] = [ref.threadId];
      const next: OrchestrationV2ThreadShell[] = [];
      for (const parentId of queue) {
        for (const child of childrenByParent.get(parentId) ?? []) {
          if (seen.has(child.id)) continue;
          seen.add(child.id);
          next.push(child);
          queue.push(child.id);
        }
      }
      return next;
    }).pipe(
      Atom.withEquality(arrayElementsEqual<OrchestrationV2ThreadShell>),
      Atom.withLabel(`environment-descendant-subagents:${key}`),
    );
  });

  return {
    environmentThreadsAtom,
    environmentThreadIndexAtom,
    environmentThreadRefsAtom,
    environmentThreadRefsByProjectAtom,
    threadRefsAtom,
    threadShellsAtom,
    visibleThreadShellsAtom,
    hiddenThreadKeysAtom,
    anyEnvironmentHidingAtom,
    quietThreadShellsAtom,
    liveNavigationThreadShellsAtom,
    navigationThreadShellsAtom,
    listedThreadGroupsAtom,
    delegatedUnderParentAtom,
    pendingSubagentRequestsAtom,
    threadShellsForProjectRefsAtom: (refs: ReadonlyArray<ScopedProjectRef>) =>
      threadShellsForProjectRefsAtomFamily(projectRefCollectionKey(refs)),
    threadShellAtom: (ref: ScopedThreadRef) => threadShellAtomFamily(threadKey(ref)),
    quietThreadShellAtom: (ref: ScopedThreadRef) => quietThreadShellAtomFamily(threadKey(ref)),
    threadWorkspaceAtom: (ref: ScopedThreadRef) => threadWorkspaceAtomFamily(threadKey(ref)),
    childThreadInputsAtom: (ref: ScopedThreadRef) => childThreadInputsAtomFamily(threadKey(ref)),
    descendantSubagentsAtom: (ref: ScopedThreadRef) =>
      descendantSubagentsAtomFamily(threadKey(ref)),
    sideChatsAtom: (ref: ScopedThreadRef) => sideChatsAtomFamily(threadKey(ref)),
  };
}
