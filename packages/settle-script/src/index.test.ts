import { expect, it } from "@effect/vitest";

import {
  decideEventReaction,
  decidePendingRow,
  decideShellDisposition,
  decideTeardown,
  decideWriteOutcome,
  type PendingRowEvent,
  type ScriptTrigger,
  type ShellOutcome,
  type ThreadEventKind,
  threadBlocksWorktree,
} from "./index.ts";

const BOOLS = [false, true] as const;
const PENDING_ROW_EVENTS: ReadonlyArray<PendingRowEvent> = [
  "settled",
  "unsettled",
  "pinned",
  "deleted",
  "metadata-updated",
];
const THREAD_EVENT_KINDS: ReadonlyArray<ThreadEventKind> = [
  "settled",
  "unsettled",
  "pinned",
  "archived",
  "deleted",
  "metadata-updated",
];
const SCRIPT_TRIGGERS: ReadonlyArray<ScriptTrigger> = ["setup", "settle"];
const SHELL_OUTCOMES: ReadonlyArray<ShellOutcome> = [
  "exited-zero",
  "exited-nonzero",
  "rejected-before-write",
  "failed-before-write",
  "shell-exited",
];

it("exhaustively enforces all 160 pending-row persistence decisions", () => {
  for (const event of PENDING_ROW_EVENTS) {
    for (const isSettled of BOOLS) {
      for (const hasWorktree of BOOLS) {
        for (const hasSettledAt of BOOLS) {
          for (const isDeleted of BOOLS) {
            for (const worktreeChanged of BOOLS) {
              const actual = decidePendingRow({
                event,
                isSettled,
                hasWorktree,
                hasSettledAt,
                isDeleted,
                worktreeChanged,
              });
              const expected =
                isDeleted || !isSettled || !hasWorktree || !hasSettledAt || worktreeChanged
                  ? "delete"
                  : event === "settled"
                    ? "enqueue-if-new-settlement"
                    : "keep";
              expect(actual).toBe(expected);
            }
          }
        }
      }
    }
  }
});

it("enforces reactor cleanup on unsettle, pin, and delete events", () => {
  const expected: Record<ThreadEventKind, ReturnType<typeof decideEventReaction>> = {
    settled: {
      runSettleCleanup: true,
      clearUnsettledScript: false,
      retryHeldScripts: true,
      enqueueFullSweep: true,
    },
    unsettled: {
      runSettleCleanup: false,
      clearUnsettledScript: true,
      retryHeldScripts: false,
      enqueueFullSweep: false,
    },
    pinned: {
      runSettleCleanup: false,
      clearUnsettledScript: true,
      retryHeldScripts: false,
      enqueueFullSweep: false,
    },
    archived: {
      runSettleCleanup: false,
      clearUnsettledScript: false,
      retryHeldScripts: true,
      enqueueFullSweep: true,
    },
    deleted: {
      runSettleCleanup: false,
      clearUnsettledScript: true,
      retryHeldScripts: true,
      enqueueFullSweep: true,
    },
    "metadata-updated": {
      runSettleCleanup: false,
      clearUnsettledScript: false,
      retryHeldScripts: true,
      enqueueFullSweep: false,
    },
  };
  for (const kind of THREAD_EVENT_KINDS) {
    expect(decideEventReaction(kind)).toEqual(expected[kind]);
  }
});

it("exhaustively enforces all 32 worktree peer occupancy rules", () => {
  for (const isSelf of BOOLS) {
    for (const isDeleted of BOOLS) {
      for (const isArchived of BOOLS) {
        for (const isSettled of BOOLS) {
          for (const parentInSameWorktree of BOOLS) {
            expect(
              threadBlocksWorktree({
                isSelf,
                isDeleted,
                isArchived,
                isSettled,
                parentInSameWorktree,
              }),
            ).toBe(!isSelf && !isDeleted && !isArchived && !isSettled && !parentInSameWorktree);
          }
        }
      }
    }
  }
});

it("exhaustively enforces all 64 atomic teardown authorization decisions", () => {
  for (const claimValid of BOOLS) {
    for (const readOk of BOOLS) {
      for (const persisted of BOOLS) {
        for (const selfStillSettledHere of BOOLS) {
          for (const parentInSameWorktree of BOOLS) {
            for (const otherActiveThreadInWorktree of BOOLS) {
              const actual = decideTeardown({
                claimValid,
                readOk,
                persisted,
                selfStillSettledHere,
                parentInSameWorktree,
                otherActiveThreadInWorktree,
              });
              const expected = !claimValid
                ? "drop-stale-claim"
                : !readOk || !persisted || !selfStillSettledHere || parentInSameWorktree
                  ? "dequeue"
                  : otherActiveThreadInWorktree
                    ? "hold-for-worktree"
                    : "authorize";
              expect(actual).toBe(expected);
            }
          }
        }
      }
    }
  }
});

it("exhaustively enforces all 16 post-write outcome decisions", () => {
  for (const written of BOOLS) {
    for (const primaryClaimStillActive of BOOLS) {
      for (const primaryWaiting of BOOLS) {
        for (const heldForThisSettlement of BOOLS) {
          const actual = decideWriteOutcome({
            written,
            primaryClaimStillActive,
            primaryWaiting,
            heldForThisSettlement,
          });
          const expected = written
            ? {
                consumeAllClaims: true,
                releaseClaimsAndRetryWaiting: false,
                dequeuePrimary: false,
                retryPrimary: false,
              }
            : {
                consumeAllClaims: false,
                releaseClaimsAndRetryWaiting: true,
                dequeuePrimary: primaryClaimStillActive && !heldForThisSettlement,
                retryPrimary: primaryClaimStillActive && heldForThisSettlement && primaryWaiting,
              };
          expect(actual).toEqual(expected);
        }
      }
    }
  }
});

it("exhaustively enforces all 10 script shell closing dispositions", () => {
  for (const trigger of SCRIPT_TRIGGERS) {
    for (const outcome of SHELL_OUTCOMES) {
      const actual = decideShellDisposition(trigger, outcome);
      const expected =
        trigger === "settle"
          ? outcome === "exited-zero" ||
            outcome === "rejected-before-write" ||
            outcome === "failed-before-write"
            ? "close-force"
            : "keep-open"
          : outcome === "exited-zero"
            ? "close-idle"
            : "keep-open";
      expect(actual).toBe(expected);
    }
  }
});
