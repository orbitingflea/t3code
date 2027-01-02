import { assert, describe, it } from "@effect/vitest";

import {
  decideLimitRecovery,
  EARLY_RETRY_0_DELAY_MS,
  EARLY_RETRY_1_DELAY_MS,
  MAX_OVERDUE_ARM_MS,
  nextRunRetry,
  nextThreadRetry,
  parseEarlyAttempt,
  type EarlyAttempt,
  type LimitRecoveryInput,
} from "./index.ts";

const T0 = 1_780_000_000_000;
const RESET = T0 + 60 * 60_000;

const baseInput = (overrides: Partial<LimitRecoveryInput> = {}): LimitRecoveryInput => ({
  eligible: true,
  failedAtMs: T0,
  resetMs: RESET,
  nowMs: T0,
  sameRun: false,
  sameReset: false,
  recoveryAutoResume: false,
  explicitResumeKnown: true,
  recoveryMatchesRefusedSource: false,
  refusedContinuationBackoff: false,
  workflowStep: false,
  autoResumePref: true,
  snoozePref: false,
  snoozedUntilMs: null,
  attempt: "none",
  allowEarlyRetry: true,
  ...overrides,
});

describe("@t3tools/limit-recovery", () => {
  it("exports the proven timing constants", () => {
    assert.strictEqual(MAX_OVERDUE_ARM_MS, 24 * 60 * 60_000);
    assert.strictEqual(EARLY_RETRY_0_DELAY_MS, 2 * 60_000);
    assert.strictEqual(EARLY_RETRY_1_DELAY_MS, 28 * 60_000);
  });

  it("parses early-retry message prefixes cleanly", () => {
    assert.strictEqual(parseEarlyAttempt(undefined), "none");
    assert.strictEqual(parseEarlyAttempt("user-message"), "none");
    assert.strictEqual(parseEarlyAttempt("limit-resume:thread:run"), "none");
    assert.strictEqual(parseEarlyAttempt("limit-retry:0:thread:run"), "after-zero");
    assert.strictEqual(parseEarlyAttempt("limit-retry:1:thread:run"), "exhausted");
    assert.strictEqual(parseEarlyAttempt("limit-retry:2:thread:run"), "exhausted");
  });

  it("caps early retries at two attempts before falling back to limit-resume at reset", () => {
    const r0 = nextRunRetry({
      failedAtMs: T0,
      resetMs: RESET,
      refusedContinuation: false,
      attempt: "none",
    });
    assert.deepStrictEqual(r0, {
      hasRetry: true,
      atMs: T0 + EARLY_RETRY_0_DELAY_MS,
      kind: "limit-retry:0",
    });

    const r1 = nextRunRetry({
      failedAtMs: r0.atMs,
      resetMs: RESET,
      refusedContinuation: false,
      attempt: "after-zero",
    });
    assert.deepStrictEqual(r1, {
      hasRetry: true,
      atMs: r0.atMs + EARLY_RETRY_1_DELAY_MS,
      kind: "limit-retry:1",
    });

    const r2 = nextRunRetry({
      failedAtMs: r1.atMs,
      resetMs: RESET,
      refusedContinuation: false,
      attempt: "exhausted",
    });
    assert.deepStrictEqual(r2, {
      hasRetry: true,
      atMs: RESET,
      kind: "limit-resume",
    });
  });

  it("dispatches limit-resume rather than limit-retry:0 once nowMs reaches resetMs", () => {
    const decision = decideLimitRecovery(
      baseInput({
        sameRun: true,
        sameReset: true,
        recoveryAutoResume: true,
        nowMs: RESET,
        attempt: "none",
        allowEarlyRetry: true,
      }),
    );
    assert.deepStrictEqual(decision, {
      action: "dispatch",
      armAutoResume: false,
      armSnooze: false,
      dispatchKind: "limit-resume",
    });
  });

  it("enforces expired-reset, 24h overdue cutoff, workflow, snooze, and refused-backoff invariants", () => {
    assert.strictEqual(decideLimitRecovery(baseInput({ resetMs: T0 })).action, "skip");
    assert.strictEqual(decideLimitRecovery(baseInput({ resetMs: Number.NaN })).action, "skip");
    assert.strictEqual(
      decideLimitRecovery(baseInput({ nowMs: RESET + MAX_OVERDUE_ARM_MS + 1 })).action,
      "skip",
    );
    assert.strictEqual(
      decideLimitRecovery(baseInput({ nowMs: RESET + MAX_OVERDUE_ARM_MS })).action,
      "arm",
    );

    assert.strictEqual(decideLimitRecovery(baseInput({ workflowStep: true })).action, "skip");
    assert.deepStrictEqual(
      decideLimitRecovery(
        baseInput({
          workflowStep: true,
          sameRun: true,
          sameReset: true,
          recoveryAutoResume: true,
          explicitResumeKnown: false,
          nowMs: RESET,
        }),
      ),
      {
        action: "rearm-legacy-workflow",
        armAutoResume: true,
        armSnooze: false,
        dispatchKind: "limit-resume",
      },
    );

    assert.strictEqual(
      decideLimitRecovery(
        baseInput({
          sameRun: true,
          sameReset: true,
          recoveryAutoResume: true,
          nowMs: RESET + 1_000,
          snoozedUntilMs: RESET + 60_000,
        }),
      ).action,
      "skip",
    );

    assert.strictEqual(
      decideLimitRecovery(
        baseInput({
          sameRun: true,
          sameReset: true,
          recoveryAutoResume: true,
          refusedContinuationBackoff: true,
          nowMs: T0 + EARLY_RETRY_0_DELAY_MS,
        }),
      ).action,
      "skip",
    );
  });

  it("matches nextThreadRetry snooze clamping across attempts and flags", () => {
    for (const attempt of ["none", "after-zero", "exhausted"] as ReadonlyArray<EarlyAttempt>) {
      const snoozedPastReset = nextThreadRetry({
        armed: true,
        recoveryAutoResume: true,
        explicitResumeKnown: true,
        workflowStep: false,
        refusedContinuationBackoff: false,
        failedAtMs: T0,
        resetMs: RESET,
        snoozedUntilMs: RESET + 5_000,
        attempt,
      });
      assert.deepStrictEqual(snoozedPastReset, {
        hasRetry: true,
        atMs: RESET + 5_000,
        kind: "limit-resume",
      });

      const snoozedBeforeReset = nextThreadRetry({
        armed: true,
        recoveryAutoResume: true,
        explicitResumeKnown: true,
        workflowStep: false,
        refusedContinuationBackoff: false,
        failedAtMs: T0,
        resetMs: RESET,
        snoozedUntilMs: T0 + 10 * 60_000,
        attempt,
      });
      assert.isTrue(snoozedBeforeReset.hasRetry);
      assert.isAtLeast(snoozedBeforeReset.atMs, T0 + 10 * 60_000);
      if (attempt === "none") {
        assert.strictEqual(snoozedBeforeReset.kind, "limit-retry:0");
      } else if (attempt === "after-zero") {
        assert.strictEqual(snoozedBeforeReset.atMs, T0 + EARLY_RETRY_1_DELAY_MS);
        assert.strictEqual(snoozedBeforeReset.kind, "limit-retry:1");
      } else {
        assert.strictEqual(snoozedBeforeReset.atMs, RESET);
        assert.strictEqual(snoozedBeforeReset.kind, "limit-resume");
      }
    }
  });

  it("matches the mathematical specification exhaustively across flags, attempts, and timing regimes", () => {
    const bools = [false, true] as const;
    const attempts: ReadonlyArray<EarlyAttempt> = ["none", "after-zero", "exhausted"];
    const timingCases = [
      { failedAtMs: T0, resetMs: T0, nowMs: T0, snoozedUntilMs: null },
      { failedAtMs: T0, resetMs: Number.NaN, nowMs: T0, snoozedUntilMs: null },
      { failedAtMs: T0, resetMs: RESET, nowMs: T0 + 60_000, snoozedUntilMs: null },
      { failedAtMs: T0, resetMs: RESET, nowMs: T0 + EARLY_RETRY_0_DELAY_MS, snoozedUntilMs: null },
      {
        failedAtMs: T0,
        resetMs: RESET,
        nowMs: T0 + EARLY_RETRY_1_DELAY_MS,
        snoozedUntilMs: T0 + 10 * 60_000,
      },
      {
        failedAtMs: T0,
        resetMs: RESET,
        nowMs: RESET,
        snoozedUntilMs: RESET + 1_000,
      },
      { failedAtMs: T0, resetMs: RESET, nowMs: RESET, snoozedUntilMs: null },
      { failedAtMs: T0, resetMs: RESET, nowMs: RESET + MAX_OVERDUE_ARM_MS, snoozedUntilMs: null },
      {
        failedAtMs: T0,
        resetMs: RESET,
        nowMs: RESET + MAX_OVERDUE_ARM_MS + 1,
        snoozedUntilMs: null,
      },
    ] as const;

    const specDecide = (input: LimitRecoveryInput) => {
      const skip = {
        action: "skip" as const,
        armAutoResume: false,
        armSnooze: false,
        dispatchKind: "limit-resume" as const,
      };
      const valid =
        Number.isFinite(input.resetMs) &&
        input.resetMs >= 0 &&
        Number.isFinite(input.failedAtMs) &&
        input.failedAtMs >= 0 &&
        Number.isFinite(input.nowMs) &&
        input.nowMs >= 0;
      if (!input.eligible || !valid || input.resetMs <= input.failedAtMs) return skip;
      const armed = input.sameRun && input.sameReset;
      if (!armed) {
        if (input.nowMs > input.resetMs && input.nowMs - input.resetMs > MAX_OVERDUE_ARM_MS) {
          return skip;
        }
        const fromEarly = input.attempt !== "none";
        const carry =
          input.allowEarlyRetry && input.recoveryAutoResume && (input.sameRun || fromEarly);
        const eff = input.autoResumePref || carry;
        const resumes =
          (eff && !input.workflowStep) ||
          (input.recoveryAutoResume && input.recoveryMatchesRefusedSource);
        const armSnooze = input.snoozePref && input.resetMs > input.nowMs;
        if (!resumes && !armSnooze) return skip;
        return {
          action: "arm" as const,
          armAutoResume: resumes,
          armSnooze,
          dispatchKind: "limit-resume" as const,
        };
      }
      if (input.recoveryAutoResume && !input.explicitResumeKnown && input.workflowStep) {
        return {
          action: "rearm-legacy-workflow" as const,
          armAutoResume: true,
          armSnooze: false,
          dispatchKind: "limit-resume" as const,
        };
      }
      if (!input.recoveryAutoResume) return skip;
      if (input.snoozedUntilMs !== null && input.snoozedUntilMs > input.nowMs) return skip;
      if (input.allowEarlyRetry) {
        const retry = nextThreadRetry({
          armed: true,
          recoveryAutoResume: true,
          explicitResumeKnown: input.explicitResumeKnown,
          workflowStep: input.workflowStep,
          refusedContinuationBackoff: input.refusedContinuationBackoff,
          failedAtMs: input.failedAtMs,
          resetMs: input.resetMs,
          snoozedUntilMs: input.snoozedUntilMs,
          attempt: input.attempt,
        });
        if (!retry.hasRetry || retry.atMs > input.nowMs) return skip;
        return {
          action: "dispatch" as const,
          armAutoResume: false,
          armSnooze: false,
          dispatchKind: input.nowMs < input.resetMs ? retry.kind : ("limit-resume" as const),
        };
      }
      if (input.resetMs > input.nowMs) return skip;
      return {
        action: "dispatch" as const,
        armAutoResume: false,
        armSnooze: false,
        dispatchKind: "limit-resume" as const,
      };
    };

    let checked = 0;
    for (const timing of timingCases) {
      for (const attempt of attempts) {
        for (const armedPair of [
          [false, false],
          [true, false],
          [false, true],
          [true, true],
        ] as const) {
          for (const recoveryAutoResume of bools) {
            for (const workflowStep of bools) {
              for (const allowEarlyRetry of bools) {
                for (const flags of [
                  {
                    eligible: true,
                    explicitResumeKnown: true,
                    recoveryMatchesRefusedSource: false,
                    refusedContinuationBackoff: false,
                    autoResumePref: true,
                    snoozePref: false,
                  },
                  {
                    eligible: true,
                    explicitResumeKnown: false,
                    recoveryMatchesRefusedSource: true,
                    refusedContinuationBackoff: true,
                    autoResumePref: false,
                    snoozePref: true,
                  },
                  {
                    eligible: false,
                    explicitResumeKnown: true,
                    recoveryMatchesRefusedSource: false,
                    refusedContinuationBackoff: false,
                    autoResumePref: true,
                    snoozePref: true,
                  },
                ] as const) {
                  const input: LimitRecoveryInput = {
                    ...timing,
                    ...flags,
                    sameRun: armedPair[0],
                    sameReset: armedPair[1],
                    recoveryAutoResume,
                    workflowStep,
                    attempt,
                    allowEarlyRetry,
                  };
                  assert.deepStrictEqual(decideLimitRecovery(input), specDecide(input));
                  checked += 1;
                }
              }
            }
          }
        }
      }
    }
    assert.strictEqual(checked, 2592);
  });
});
