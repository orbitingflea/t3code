import { settleScriptWasm } from "./settleScriptWasm.generated.ts";

const PENDING_ROW_EVENTS = [
  "settled",
  "unsettled",
  "pinned",
  "deleted",
  "metadata-updated",
] as const;
const PENDING_ROW_ACTIONS = ["keep", "enqueue-if-new-settlement", "delete"] as const;
const THREAD_EVENT_KINDS = [
  "settled",
  "unsettled",
  "pinned",
  "archived",
  "deleted",
  "metadata-updated",
] as const;
const TEARDOWN_VERDICTS = [
  "authorize",
  "hold-for-worktree",
  "dequeue",
  "drop-stale-claim",
] as const;
const SCRIPT_TRIGGERS = ["setup", "settle"] as const;
const SHELL_OUTCOMES = [
  "exited-zero",
  "exited-nonzero",
  "rejected-before-write",
  "failed-before-write",
  "shell-exited",
] as const;
const SHELL_DISPOSITIONS = ["keep-open", "close-idle", "close-force"] as const;

export type PendingRowEvent = (typeof PENDING_ROW_EVENTS)[number];
export type PendingRowAction = (typeof PENDING_ROW_ACTIONS)[number];
export type ThreadEventKind = (typeof THREAD_EVENT_KINDS)[number];
export type TeardownVerdict = (typeof TEARDOWN_VERDICTS)[number];
export type ScriptTrigger = (typeof SCRIPT_TRIGGERS)[number];
export type ShellOutcome = (typeof SHELL_OUTCOMES)[number];
export type ShellDisposition = (typeof SHELL_DISPOSITIONS)[number];

export interface PendingRowInput {
  readonly event: PendingRowEvent;
  readonly isSettled: boolean;
  readonly hasWorktree: boolean;
  readonly hasSettledAt: boolean;
  readonly isDeleted: boolean;
  readonly worktreeChanged: boolean;
}

export interface EventReaction {
  readonly runSettleCleanup: boolean;
  readonly clearUnsettledScript: boolean;
  readonly retryHeldScripts: boolean;
  readonly enqueueFullSweep: boolean;
}

export interface WorktreePeerInput {
  readonly isSelf: boolean;
  readonly isDeleted: boolean;
  readonly isArchived: boolean;
  readonly isSettled: boolean;
  readonly parentInSameWorktree: boolean;
}

export interface TeardownInput {
  readonly claimValid: boolean;
  readonly readOk: boolean;
  readonly persisted: boolean;
  readonly selfStillSettledHere: boolean;
  readonly parentInSameWorktree: boolean;
  readonly otherActiveThreadInWorktree: boolean;
}

export interface WriteOutcomeInput {
  readonly written: boolean;
  readonly primaryClaimStillActive: boolean;
  readonly primaryWaiting: boolean;
  readonly heldForThisSettlement: boolean;
}

export interface WriteOutcomeDecision {
  readonly consumeAllClaims: boolean;
  readonly releaseClaimsAndRetryWaiting: boolean;
  readonly dequeuePrimary: boolean;
  readonly retryPrimary: boolean;
}

interface Core {
  readonly decide_pending_row: (
    event: number,
    isSettled: number,
    hasWorktree: number,
    hasSettledAt: number,
    isDeleted: number,
    worktreeChanged: number,
  ) => number;
  readonly decide_event_reaction: (
    kind: number,
  ) => readonly [
    runSettleCleanup: number,
    clearUnsettledScript: number,
    retryHeldScripts: number,
    enqueueFullSweep: number,
  ];
  readonly thread_blocks_worktree: (
    isSelf: number,
    isDeleted: number,
    isArchived: number,
    isSettled: number,
    parentInSameWorktree: number,
  ) => number;
  readonly decide_teardown: (
    claimValid: number,
    readOk: number,
    persisted: number,
    selfStillSettledHere: number,
    parentInSameWorktree: number,
    otherActiveThreadInWorktree: number,
  ) => number;
  readonly decide_write_outcome: (
    written: number,
    primaryClaimStillActive: number,
    primaryWaiting: number,
    heldForThisSettlement: number,
  ) => readonly [
    consumeAllClaims: number,
    releaseClaimsAndRetryWaiting: number,
    dequeuePrimary: number,
    retryPrimary: number,
  ];
  readonly decide_shell_disposition: (trigger: number, outcome: number) => number;
}

let instance: Core | undefined;

function decodeBase64(encoded: string): Uint8Array<ArrayBuffer> {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function loadCore(): Core {
  const module = new WebAssembly.Module(decodeBase64(settleScriptWasm));
  return new WebAssembly.Instance(module).exports as unknown as Core;
}

const core = () => (instance ??= loadCore());

/** Decides how projection persistence updates `pending_settle_scripts` for a thread lifecycle event. */
export const decidePendingRow = (input: PendingRowInput): PendingRowAction =>
  PENDING_ROW_ACTIONS[
    core().decide_pending_row(
      PENDING_ROW_EVENTS.indexOf(input.event),
      Number(input.isSettled),
      Number(input.hasWorktree),
      Number(input.hasSettledAt),
      Number(input.isDeleted),
      Number(input.worktreeChanged),
    )
  ]!;

/** Decides how `ThreadSettlementService` reacts to a thread lifecycle domain event. */
export const decideEventReaction = (kind: ThreadEventKind): EventReaction => {
  const [runSettleCleanup, clearUnsettledScript, retryHeldScripts, enqueueFullSweep] =
    core().decide_event_reaction(THREAD_EVENT_KINDS.indexOf(kind));
  return {
    runSettleCleanup: runSettleCleanup !== 0,
    clearUnsettledScript: clearUnsettledScript !== 0,
    retryHeldScripts: retryHeldScripts !== 0,
    enqueueFullSweep: enqueueFullSweep !== 0,
  };
};

/** Decides whether a peer thread in the same atomic worktree snapshot blocks teardown. */
export const threadBlocksWorktree = (peer: WorktreePeerInput): boolean =>
  core().thread_blocks_worktree(
    Number(peer.isSelf),
    Number(peer.isDeleted),
    Number(peer.isArchived),
    Number(peer.isSettled),
    Number(peer.parentInSameWorktree),
  ) !== 0;

/** Decides whether a settle script may proceed, hold, dequeue, or drop a stale claim. */
export const decideTeardown = (input: TeardownInput): TeardownVerdict =>
  TEARDOWN_VERDICTS[
    core().decide_teardown(
      Number(input.claimValid),
      Number(input.readOk),
      Number(input.persisted),
      Number(input.selfStillSettledHere),
      Number(input.parentInSameWorktree),
      Number(input.otherActiveThreadInWorktree),
    )
  ]!;

/** Decides claim, queue, and retry cleanup once a settle shell's command write settles. */
export const decideWriteOutcome = (input: WriteOutcomeInput): WriteOutcomeDecision => {
  const [consumeAllClaims, releaseClaimsAndRetryWaiting, dequeuePrimary, retryPrimary] =
    core().decide_write_outcome(
      Number(input.written),
      Number(input.primaryClaimStillActive),
      Number(input.primaryWaiting),
      Number(input.heldForThisSettlement),
    );
  return {
    consumeAllClaims: consumeAllClaims !== 0,
    releaseClaimsAndRetryWaiting: releaseClaimsAndRetryWaiting !== 0,
    dequeuePrimary: dequeuePrimary !== 0,
    retryPrimary: retryPrimary !== 0,
  };
};

/** Decides how a project script terminal is closed after its write or completion outcome. */
export const decideShellDisposition = (
  trigger: ScriptTrigger,
  outcome: ShellOutcome,
): ShellDisposition =>
  SHELL_DISPOSITIONS[
    core().decide_shell_disposition(
      SCRIPT_TRIGGERS.indexOf(trigger),
      SHELL_OUTCOMES.indexOf(outcome),
    )
  ]!;
