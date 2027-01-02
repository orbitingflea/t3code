import { limitRecoveryWasm } from "./limitRecoveryWasm.generated.ts";

const EARLY_ATTEMPTS = ["none", "after-zero", "exhausted"] as const;
const RETRY_KINDS = ["limit-retry:0", "limit-retry:1", "limit-resume"] as const;
const ACTION_KINDS = ["skip", "arm", "rearm-legacy-workflow", "dispatch"] as const;

export type EarlyAttempt = (typeof EARLY_ATTEMPTS)[number];
export type RetryKind = (typeof RETRY_KINDS)[number];
export type RecoveryActionKind = (typeof ACTION_KINDS)[number];

export interface NextRetry {
  readonly hasRetry: boolean;
  readonly atMs: number;
  readonly kind: RetryKind;
}

export interface NextThreadRetryInput {
  readonly armed: boolean;
  readonly recoveryAutoResume: boolean;
  readonly explicitResumeKnown: boolean;
  readonly workflowStep: boolean;
  readonly refusedContinuationBackoff: boolean;
  readonly failedAtMs: number;
  readonly resetMs: number;
  readonly snoozedUntilMs: number | null;
  readonly attempt: EarlyAttempt;
}

export interface LimitRecoveryInput {
  readonly eligible: boolean;
  readonly failedAtMs: number;
  readonly resetMs: number;
  readonly nowMs: number;
  readonly sameRun: boolean;
  readonly sameReset: boolean;
  readonly recoveryAutoResume: boolean;
  readonly explicitResumeKnown: boolean;
  readonly recoveryMatchesRefusedSource: boolean;
  readonly refusedContinuationBackoff: boolean;
  readonly workflowStep: boolean;
  readonly autoResumePref: boolean;
  readonly snoozePref: boolean;
  readonly snoozedUntilMs: number | null;
  readonly attempt: EarlyAttempt;
  readonly allowEarlyRetry: boolean;
}

export interface LimitRecoveryDecision {
  readonly action: RecoveryActionKind;
  readonly armAutoResume: boolean;
  readonly armSnooze: boolean;
  readonly dispatchKind: RetryKind;
}

interface Core {
  readonly MAX_OVERDUE_ARM_MS: () => bigint;
  readonly EARLY_RETRY_0_DELAY_MS: () => bigint;
  readonly EARLY_RETRY_1_DELAY_MS: () => bigint;
  readonly next_run_retry: (
    failedAtMs: bigint,
    resetMs: bigint,
    refusedContinuation: number,
    attempt: number,
  ) => readonly [hasRetry: number, atMs: bigint, kind: number];
  readonly next_thread_retry: (
    armed: number,
    recoveryAutoResume: number,
    explicitResumeKnown: number,
    workflowStep: number,
    resetValid: number,
    refusedContinuationBackoff: number,
    failedAtMs: bigint,
    resetMs: bigint,
    hasSnooze: number,
    snoozedUntilMs: bigint,
    attempt: number,
  ) => readonly [hasRetry: number, atMs: bigint, kind: number];
  readonly decide_limit_recovery: (
    resetValid: number,
    failedAtMs: bigint,
    resetMs: bigint,
    nowMs: bigint,
    hasSnooze: number,
    snoozedUntilMs: bigint,
    eligible: number,
    sameRun: number,
    sameReset: number,
    recoveryAutoResume: number,
    explicitResumeKnown: number,
    recoveryMatchesRefusedSource: number,
    refusedContinuationBackoff: number,
    workflowStep: number,
    autoResumePref: number,
    snoozePref: number,
    attempt: number,
    allowEarlyRetry: number,
  ) => readonly [action: number, armAutoResume: number, armSnooze: number, dispatchKind: number];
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
  const module = new WebAssembly.Module(decodeBase64(limitRecoveryWasm));
  return new WebAssembly.Instance(module).exports as unknown as Core;
}

const core = () => (instance ??= loadCore());

const MAX_U64 = (1n << 64n) - 1n;

function toU64(ms: number): bigint {
  if (!Number.isFinite(ms) || ms <= 0) return 0n;
  const truncated = BigInt(Math.floor(ms));
  return truncated > MAX_U64 ? MAX_U64 : truncated;
}

function isValidEpochMs(ms: number): boolean {
  return Number.isFinite(ms) && ms >= 0;
}

export const MAX_OVERDUE_ARM_MS = Number(core().MAX_OVERDUE_ARM_MS());
export const EARLY_RETRY_0_DELAY_MS = Number(core().EARLY_RETRY_0_DELAY_MS());
export const EARLY_RETRY_1_DELAY_MS = Number(core().EARLY_RETRY_1_DELAY_MS());

/** Maps a limited run's user message ID onto its prior early-retry stage. */
export function parseEarlyAttempt(runMessageId?: string | null): EarlyAttempt {
  if (!runMessageId?.startsWith("limit-retry:")) return "none";
  const attempt = runMessageId.split(":")[1];
  return attempt === "0" ? "after-zero" : "exhausted";
}

/** Computes the next retry time and kind for a single usage-limited run before snooze adjustment. */
export function nextRunRetry(input: {
  readonly failedAtMs: number;
  readonly resetMs: number;
  readonly refusedContinuation: boolean;
  readonly attempt: EarlyAttempt;
}): NextRetry {
  if (!isValidEpochMs(input.resetMs)) {
    return { hasRetry: false, atMs: input.resetMs, kind: "limit-resume" };
  }
  const [hasRetry, atMs, kind] = core().next_run_retry(
    toU64(input.failedAtMs),
    toU64(input.resetMs),
    Number(input.refusedContinuation),
    EARLY_ATTEMPTS.indexOf(input.attempt),
  );
  return {
    hasRetry: hasRetry !== 0,
    atMs: hasRetry !== 0 ? Number(atMs) : Number.POSITIVE_INFINITY,
    kind: RETRY_KINDS[kind]!,
  };
}

/** Computes the next wake time and retry kind for an armed usage-limited thread. */
export function nextThreadRetry(input: NextThreadRetryInput): NextRetry {
  const resetValid = isValidEpochMs(input.resetMs);
  const hasSnooze = input.snoozedUntilMs !== null && isValidEpochMs(input.snoozedUntilMs);
  const [hasRetry, atMs, kind] = core().next_thread_retry(
    Number(input.armed),
    Number(input.recoveryAutoResume),
    Number(input.explicitResumeKnown),
    Number(input.workflowStep),
    Number(resetValid),
    Number(input.refusedContinuationBackoff),
    toU64(input.failedAtMs),
    resetValid ? toU64(input.resetMs) : 0n,
    Number(hasSnooze),
    hasSnooze ? toU64(input.snoozedUntilMs!) : 0n,
    EARLY_ATTEMPTS.indexOf(input.attempt),
  );
  return {
    hasRetry: hasRetry !== 0,
    atMs: hasRetry !== 0 ? Number(atMs) : Number.POSITIVE_INFINITY,
    kind: RETRY_KINDS[kind]!,
  };
}

/** Decides whether a usage-limited thread should skip, arm, re-arm a legacy workflow, or dispatch. */
export function decideLimitRecovery(input: LimitRecoveryInput): LimitRecoveryDecision {
  const resetValid =
    isValidEpochMs(input.resetMs) &&
    isValidEpochMs(input.failedAtMs) &&
    isValidEpochMs(input.nowMs);
  const hasSnooze = input.snoozedUntilMs !== null && isValidEpochMs(input.snoozedUntilMs);
  const [action, armAutoResume, armSnooze, dispatchKind] = core().decide_limit_recovery(
    Number(resetValid),
    toU64(input.failedAtMs),
    resetValid ? toU64(input.resetMs) : 0n,
    toU64(input.nowMs),
    Number(hasSnooze),
    hasSnooze ? toU64(input.snoozedUntilMs!) : 0n,
    Number(input.eligible),
    Number(input.sameRun),
    Number(input.sameReset),
    Number(input.recoveryAutoResume),
    Number(input.explicitResumeKnown),
    Number(input.recoveryMatchesRefusedSource),
    Number(input.refusedContinuationBackoff),
    Number(input.workflowStep),
    Number(input.autoResumePref),
    Number(input.snoozePref),
    EARLY_ATTEMPTS.indexOf(input.attempt),
    Number(input.allowEarlyRetry),
  );
  return {
    action: ACTION_KINDS[action]!,
    armAutoResume: armAutoResume !== 0,
    armSnooze: armSnooze !== 0,
    dispatchKind: RETRY_KINDS[dispatchKind]!,
  };
}
