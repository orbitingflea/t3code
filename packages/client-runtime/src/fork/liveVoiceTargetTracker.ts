import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import type { LiveVoiceDetector, LiveVoiceSessionSnapshot } from "./liveVoiceSession.ts";
import type { LiveVoiceStateMachine } from "./liveVoiceStateMachine.ts";

/** The thread a live session talks to. Clients add what they need to send and draft there. */
export interface LiveVoiceTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly ownerKey: string;
  readonly label: string;
}

export function matchesLiveVoiceTarget(
  target: LiveVoiceTarget | null,
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): boolean {
  return (
    target !== null &&
    threadId !== null &&
    target.environmentId === environmentId &&
    target.threadId === threadId
  );
}

/** Whether a conversation is on, from the first tap until the user hangs up or it fails. */
export function isLiveVoiceActive(snapshot: LiveVoiceSessionSnapshot): boolean {
  return snapshot.phase !== "idle" && snapshot.phase !== "error" && !snapshot.hangingUp;
}

export function isLiveVoiceActiveIn(
  snapshot: LiveVoiceSessionSnapshot,
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): boolean {
  return (
    isLiveVoiceActive(snapshot) && matchesLiveVoiceTarget(snapshot.target, environmentId, threadId)
  );
}

export interface LiveVoiceTargetTrackerDeps {
  readonly prepareEndpoint: (
    environmentId: EnvironmentId,
    signal: AbortSignal,
  ) => Promise<{ readonly earlyChunkSupported?: boolean | undefined } | void>;
}

interface TargetTrackerHost<Target extends LiveVoiceTarget> {
  readonly state: () => {
    readonly activeText: boolean;
    readonly generation: number;
    readonly fsm: LiveVoiceStateMachine | null;
    readonly vadClient: LiveVoiceDetector | null;
    readonly signal: AbortSignal | undefined;
  };
  readonly onPreview: (next: Target) => void;
  readonly onCommit: (fsm: LiveVoiceStateMachine, commit: () => void, generation: number) => void;
  readonly onPrepareFailed: (error: unknown, generation: number) => void;
}

/**
 * Tracks the session's active and pending target across rapid thread switches, coalescing
 * concurrent moves and rolling back once when a followed environment fails to prepare.
 */
export class LiveVoiceTargetTracker<Target extends LiveVoiceTarget> {
  private readonly deps: LiveVoiceTargetTrackerDeps;
  private readonly host: TargetTrackerHost<Target>;
  target: Target | null = null;
  private nextTarget: Target | null = null;
  private nextAllowFallback = true;
  private prepareId = 0;
  private pendingMove: Promise<void> | null = null;

  constructor(deps: LiveVoiceTargetTrackerDeps, host: TargetTrackerHost<Target>) {
    this.deps = deps;
    this.host = host;
  }

  get shown(): Target | null {
    return this.nextTarget ?? this.target;
  }

  reset(target: Target | null): void {
    this.target = target;
    this.clearPending();
  }

  clearPending(): void {
    this.nextTarget = null;
    this.pendingMove = null;
  }

  async retarget(next: Target, allowFallback = true): Promise<void> {
    const current = this.shown;
    const { activeText, fsm, vadClient, generation } = this.host.state();
    if (!current || !activeText) return;
    if (matchesLiveVoiceTarget(current, next.environmentId, next.threadId)) return;

    if (!fsm || !vadClient) {
      this.target = next;
      this.host.onPreview(next);
      return;
    }

    this.nextTarget = next;
    this.nextAllowFallback = allowFallback;
    this.host.onPreview(next);
    this.pendingMove ??= vadClient
      .flush()
      .catch(() => undefined)
      .then(() => {
        const previous = this.target;
        const target = this.nextTarget;
        const now = this.host.state();
        if (generation !== now.generation || now.fsm !== fsm || !previous || !target) return;
        this.clearPending();
        if (matchesLiveVoiceTarget(previous, target.environmentId, target.threadId)) return;
        this.host.onCommit(
          fsm,
          () => {
            this.target = target;
          },
          generation,
        );
        if (target.environmentId !== previous.environmentId) {
          this.prepareEnvironment(this.nextAllowFallback ? previous : undefined);
        }
      });
    await this.pendingMove;
  }

  prepareEnvironment(fallback?: Target): void {
    const target = this.target;
    const { fsm, signal, generation } = this.host.state();
    if (!target || !fsm || !signal) return;
    const prepareId = ++this.prepareId;
    const isCurrent = () => {
      const now = this.host.state();
      return (
        prepareId === this.prepareId &&
        generation === now.generation &&
        now.fsm === fsm &&
        this.shown?.environmentId === target.environmentId
      );
    };
    fsm.setEarlyChunkEnabled(false);
    void this.deps.prepareEndpoint(target.environmentId, signal).then(
      (prepared) => {
        if (isCurrent()) fsm.setEarlyChunkEnabled(prepared?.earlyChunkSupported === true);
      },
      (error) => {
        if (!isCurrent()) return;
        if (fallback) {
          void this.retarget(fallback, false);
          return;
        }
        this.host.onPrepareFailed(error, generation);
      },
    );
  }
}
