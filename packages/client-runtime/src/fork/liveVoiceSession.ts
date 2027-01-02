import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LiveVoiceReplyMode } from "@t3tools/contracts/fork/voiceTurnEndpoint";
import type { SpokenCallInterruptReason } from "@t3tools/contracts/fork/spokenCall";
import type { LiveVoiceScreen } from "@t3tools/shared/fork/liveVoiceScreen";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { type M, msg, mSource } from "gt-i18n";

import { scopedThreadKey, scopeThreadRef } from "../environment/index.ts";
import { errorDisplayMessage } from "../errors/translatable.ts";
import { LiveVoiceScreenTracker, SCREEN_SAMPLE_MS } from "./liveVoiceScreenTracker.ts";
import {
  LiveVoiceSelectionTracker,
  type PreparedLiveVoiceSelections,
  type RecordLiveVoiceSelection,
} from "./liveVoiceSelectionTracker.ts";
import { LiveVoiceSpokenCall, type LiveVoiceSpokenCallDeps } from "./liveVoiceSpokenCall.ts";
import { LiveVoiceStateMachine, type LiveVoiceSegmenterAction } from "./liveVoiceStateMachine.ts";
import {
  isLiveVoiceActive,
  isLiveVoiceActiveIn,
  LiveVoiceTargetTracker,
  type LiveVoiceTargetTrackerDeps,
  matchesLiveVoiceTarget,
  type LiveVoiceTarget,
} from "./liveVoiceTargetTracker.ts";
import {
  type LiveVoiceOnScreen,
  LiveVoiceTurnQueue,
  type LiveVoiceTurnQueueDeps,
} from "./liveVoiceTurnQueue.ts";
import type { SpokenCallPlaybackStatus } from "./spokenCallPlayback.ts";

export { isLiveVoiceActiveIn, matchesLiveVoiceTarget, type LiveVoiceTarget };

const VOICE_LEVEL_HISTORY = 512;
const nowMs = () => Effect.runSync(Clock.currentTimeMillis);
const EMPTY_PREPARED_SELECTIONS: PreparedLiveVoiceSelections = {
  resolve: () => ({ selections: [], markSent: () => {} }),
};

export type LiveVoiceSessionPhase =
  | "idle"
  | "preparing"
  | "listening"
  | "speaking"
  | "checking_pause"
  | "sending"
  | "muted"
  | "error";

export interface LiveVoiceFrame {
  readonly pcm: Float32Array;
  readonly speechProbability: number;
}

/** Scores captured audio for speech. `flush` settles once every frame fed so far is reported. */
export interface LiveVoiceDetector {
  readonly feedPcm: (pcm: Float32Array) => void;
  readonly flush: () => Promise<void>;
  readonly reset: () => void;
  readonly dispose: () => void;
}

/** An open microphone. `stop` settles after the last captured audio reached `onPcm`. */
export interface LiveVoiceCapture {
  readonly start: () => void;
  readonly pause: () => void;
  readonly stop: () => Promise<void>;
  readonly dispose: () => void;
}

export interface LiveVoiceSelectionObserver<Target extends LiveVoiceTarget = LiveVoiceTarget> {
  /** Reports a selection that changed too recently to be reported yet. */
  readonly flush: () => void;
  /** Updates the call's target environment when live voice retargets. */
  readonly setTarget?: (target: Pick<Target, "environmentId">) => void;
  readonly stop: () => void;
}

export interface LiveVoiceMicrophoneOwner {
  readonly stop: () => Promise<void> | void;
}

export interface LiveVoiceSessionSnapshot<Target extends LiveVoiceTarget = LiveVoiceTarget> {
  readonly phase: LiveVoiceSessionPhase;
  readonly mode: LiveVoiceReplyMode;
  readonly fastAgent: boolean;
  readonly target: Target | null;
  /** The user has hung up; what they last said is still being collected and sent. */
  readonly hangingUp: boolean;
  readonly hasBufferedSpeech: boolean;
  /** Every thread's unfinished sends; `phase` is "sending" only for the target's own. */
  readonly pendingSends: number;
  readonly assistantPlayback: SpokenCallPlaybackStatus;
  readonly error: string | null;
}

export interface LiveVoiceSessionStartOptions {
  readonly mode?: LiveVoiceReplyMode | undefined;
  readonly fastAgent?: boolean | undefined;
}

export interface LiveVoiceSessionDeps<Target extends LiveVoiceTarget = LiveVoiceTarget>
  extends
    LiveVoiceSpokenCallDeps<Target>,
    LiveVoiceTurnQueueDeps<Target>,
    LiveVoiceTargetTrackerDeps {
  readonly fetchVadModel: (
    environmentId: EnvironmentId,
    signal: AbortSignal,
  ) => Promise<Uint8Array>;
  readonly detectTurnEndpoint: (
    environmentId: EnvironmentId,
    wav: Uint8Array<ArrayBuffer>,
    signal: AbortSignal,
  ) => Promise<{ readonly complete: boolean }>;
  readonly createVadClient: (options: {
    readonly modelBytes: Uint8Array;
    readonly onFrames: (frames: ReadonlyArray<LiveVoiceFrame>) => void;
    readonly onError: (message: string) => void;
  }) => Promise<LiveVoiceDetector>;
  readonly startCapture: (input: {
    readonly mode: LiveVoiceReplyMode;
    readonly signal: AbortSignal;
    readonly onPcm: (pcm: Float32Array) => void;
    readonly onLevel: (level: number) => void;
    readonly onError: (failure: { readonly message: string }) => void;
  }) => Promise<LiveVoiceCapture>;
  readonly claimMicrophone: (
    owner: LiveVoiceMicrophoneOwner,
  ) => (() => void) | Promise<(() => void) | null>;
  readonly notifyError: (message: string) => void;
  /** Reports what the user selects on screen, from what is selected now. */
  readonly observeSelection?: (
    record: RecordLiveVoiceSelection,
    target: Target,
  ) => LiveVoiceSelectionObserver<Target>;
  /** Looks at what the chat shows right now. */
  readonly readScreen?: (target: Target) => LiveVoiceScreen;
  /** Puts the session's own errors in the app's language. */
  readonly translate?: M;
}

const IDLE_SNAPSHOT: LiveVoiceSessionSnapshot<never> = {
  phase: "idle",
  mode: "text",
  fastAgent: false,
  target: null,
  hangingUp: false,
  hasBufferedSpeech: false,
  pendingSends: 0,
  assistantPlayback: "idle",
  error: null,
};

function subscribeSet(set: Set<() => void>, listener: () => void): () => void {
  set.add(listener);
  return () => set.delete(listener);
}

function notifySet(set: Set<() => void>): void {
  for (const listener of set) listener();
}

/** One hands-free voice conversation at a time, with its microphone, pause checks and sends. */
export class LiveVoiceSessionController<Target extends LiveVoiceTarget = LiveVoiceTarget> {
  private readonly deps: LiveVoiceSessionDeps<Target>;
  private readonly listeners = new Set<() => void>();
  private readonly levelListeners = new Set<() => void>();
  private readonly levelHistory = new Float32Array(VOICE_LEVEL_HISTORY);
  private readonly micOwner: LiveVoiceMicrophoneOwner = { stop: () => this.hangUp() };
  private readonly spokenCall: LiveVoiceSpokenCall<Target>;
  private readonly turns: LiveVoiceTurnQueue<Target>;
  private readonly targets: LiveVoiceTargetTracker<Target>;
  private readonly selections = new LiveVoiceSelectionTracker();

  private snapshot: LiveVoiceSessionSnapshot<Target> = IDLE_SNAPSHOT;
  private mode: LiveVoiceReplyMode = "text";
  private fastAgent = false;
  private fsm: LiveVoiceStateMachine | null = null;
  private vadClient: LiveVoiceDetector | null = null;
  private capture: LiveVoiceCapture | null = null;
  private releaseMic: (() => void) | null = null;
  private selectionObserver: LiveVoiceSelectionObserver<Target> | null = null;
  private readonly screen = new LiveVoiceScreenTracker();
  private screenReadAt = -Infinity;
  private lastFrameAt = 0;
  private sessionAbort: AbortController | null = null;
  private pauseAbort: AbortController | null = null;
  private pendingHangUp: Promise<void> | null = null;
  private hangingUp = false;
  private gen = 0;
  private startSeq = 0;

  constructor(deps: LiveVoiceSessionDeps<Target>) {
    this.deps = deps;
    this.targets = new LiveVoiceTargetTracker(deps, {
      state: () => ({
        activeText: this.mode === "text" && isLiveVoiceActive(this.snapshot),
        generation: this.gen,
        fsm: this.fsm,
        vadClient: this.vadClient,
        signal: this.sessionAbort?.signal,
      }),
      onPreview: (target) => this.publish({ ...this.snapshot, target, error: null }),
      onCommit: (fsm, commit, gen) => {
        this.abortPause();
        this.handleActions(fsm.finishUtterance(), gen);
        const previous = this.targets.target;
        commit();
        if (previous?.environmentId !== this.targets.target?.environmentId) {
          const nextTarget = this.targets.target;
          this.selections.changeEnvironment(nowMs(), () => {
            if (nextTarget) this.selectionObserver?.setTarget?.(nextTarget);
          });
        }
        this.forgetScreen();
        if (this.capture) this.syncActiveSnapshot(gen);
      },
      onPrepareFailed: (error, gen) =>
        this.failSession(this.errorText(error, msg("Could not start live voice.")), gen),
    });
    this.spokenCall = new LiveVoiceSpokenCall(deps, {
      isUserMidUtterance: this.isMidUtterance,
      isUserBusy: () => this.isMidUtterance() || this.turns.hasPendingFor(this.targets.target),
      onMicGateChange: (gated) => {
        if (gated) {
          if (!this.fsm?.getSnapshot().muted && !this.fsm?.isPendingMute()) {
            this.capture?.pause();
            this.vadClient?.reset();
            this.resetLevels();
          }
        } else if (!this.pendingHangUp && !this.fsm?.isPendingMute()) {
          this.resumeMic();
        }
      },
      onStateChange: () => this.fsm && this.targets.target && this.syncActiveSnapshot(this.gen),
      onError: (error) => {
        this.publish({ ...this.snapshot, error });
        this.deps.notifyError(error);
      },
    });
    this.turns = new LiveVoiceTurnQueue(deps, {
      translate: this.translate,
      onReportError: (target, message) => this.reportError(target, message),
      onPendingChange: () => {
        if (this.fsm && this.targets.target) return this.syncActiveSnapshot(this.gen);
        this.publish({ ...this.snapshot, pendingSends: this.turns.pendingSends });
      },
    });
  }

  private readonly translate: M = (m) => (this.deps.translate ?? mSource)(m);
  private errorText(error: unknown, fallback: string): string {
    return errorDisplayMessage(error, this.translate) ?? this.translate(fallback);
  }

  readonly subscribe = (listener: () => void) => subscribeSet(this.listeners, listener);
  readonly getSnapshot = () => this.snapshot;
  readonly subscribeLevel = (listener: () => void) => subscribeSet(this.levelListeners, listener);
  readonly getLevelHistory = () => this.levelHistory;

  async start(target: Target, options?: LiveVoiceSessionStartOptions): Promise<void> {
    const mode: LiveVoiceReplyMode = options?.mode ?? "text";
    const fastAgent = mode === "text" && options?.fastAgent === true;
    const seq = ++this.startSeq;
    if (this.pendingHangUp || this.snapshot.phase !== "idle") await this.runHangUp();
    if (seq !== this.startSeq) return;

    const gen = ++this.gen;
    const isGen = () => gen === this.gen;
    const { deps } = this;
    const release = await deps.claimMicrophone(this.micOwner);
    if (!release) return;
    if (!isGen()) return release();
    this.releaseMic?.();
    this.releaseMic = release;

    const abort = new AbortController();
    this.sessionAbort = abort;
    this.mode = mode;
    this.fastAgent = fastAgent;
    this.targets.reset(target);
    this.resetLevels();
    if (mode === "spoken") this.spokenCall.startPlayback(target.environmentId);
    this.publishReset({ phase: "preparing", mode, fastAgent, target });

    const alive = () => isGen() && !abort.signal.aborted;
    try {
      const [prepareResult, modelBytes] = await Promise.all([
        deps.prepareEndpoint(target.environmentId, abort.signal),
        deps.fetchVadModel(target.environmentId, abort.signal),
      ]);
      abort.signal.throwIfAborted();

      const fsm = new LiveVoiceStateMachine({
        utteranceIdPrefix: `lv_${deps.randomUUID().slice(0, 8)}`,
        earlyChunkEnabled: prepareResult?.earlyChunkSupported === true,
      });
      const vadClient = await deps.createVadClient({
        modelBytes,
        onFrames: (frames) => {
          if (!isGen() || this.fsm !== fsm) return;
          this.lastFrameAt = nowMs();
          for (const frame of frames) {
            this.handleActions(fsm.pushFrame(frame.pcm, frame.speechProbability), gen);
            if (
              this.mode === "spoken" &&
              this.spokenCall.tryBargeIn(fsm.getSnapshot().continuousVoicedMs)
            ) {
              fsm.keepUtterance();
            }
          }
          if (this.pauseAbort !== null && fsm.getSnapshot().pendingCheckId === null) {
            this.abortPause();
          }
          if (this.isMidUtterance() && this.lastFrameAt - this.screenReadAt >= SCREEN_SAMPLE_MS)
            this.readScreen();
          this.syncActiveSnapshot(gen);
        },
        onError: (message) => isGen() && this.failSession(message, gen),
      });
      if (!alive()) return vadClient.dispose();

      this.fsm = fsm;
      this.vadClient = vadClient;
      if (this.targets.target?.environmentId !== target.environmentId) {
        this.targets.prepareEnvironment(target);
      }
      if (mode === "spoken") this.spokenCall.connectBridge(target);

      const suppressed = () => this.spokenCall.micGated || this.fsm?.getSnapshot().muted === true;
      const capture = await deps.startCapture({
        mode,
        signal: abort.signal,
        onPcm: (pcm) => isGen() && !suppressed() && vadClient.feedPcm(pcm),
        onLevel: (level) => {
          if (!isGen()) return;
          this.levelHistory.copyWithin(0, 1);
          this.levelHistory[VOICE_LEVEL_HISTORY - 1] = suppressed() ? 0 : level;
          notifySet(this.levelListeners);
        },
        onError: (failure) =>
          isGen() &&
          this.failSession(
            failure.message || this.translate(msg("Microphone processing failed.")),
            gen,
          ),
      });
      if (!alive()) return capture.dispose();
      this.capture = capture;
      this.selectionObserver =
        deps.observeSelection?.(this.selections.record, this.targets.target ?? target) ?? null;
      this.syncActiveSnapshot(gen);
    } catch (error) {
      if (alive())
        this.failToError(
          mode,
          fastAgent,
          this.errorText(error, msg("Could not start live voice.")),
        );
    }
  }

  /** Moves text live voice to another thread, flushing earlier speech to the previous thread. */
  retarget(next: Target): Promise<void> {
    return this.targets.retarget(next);
  }

  stopAssistantPlayback(reason: SpokenCallInterruptReason = "manual_stop"): boolean {
    return this.mode === "spoken" && !this.pendingHangUp && this.spokenCall.stop(reason);
  }

  notifySpeechSettingsChanged(): void {
    if (this.mode === "spoken" && this.targets.target) this.spokenCall.notifySettingsChanged();
  }

  toggleMute(): void {
    const fsm = this.fsm;
    if (!fsm || !this.targets.target || this.pendingHangUp) return;
    const gen = this.gen;
    const { muted } = fsm.getSnapshot();
    this.abortPause();
    if (fsm.isPendingMute()) {
      if (muted) fsm.unmute();
      else fsm.beginMute();
      return this.syncActiveSnapshot(gen);
    }
    if (muted) {
      fsm.unmute();
      this.resumeMic();
      return this.syncActiveSnapshot(gen);
    }
    this.capture?.pause();
    this.resetLevels();
    fsm.beginMute();
    this.syncActiveSnapshot(gen);

    const finalize = () => {
      if (gen !== this.gen || this.pendingHangUp || this.fsm !== fsm) return;
      const actions = fsm.finishMute();
      this.resumeMic();
      this.handleActions(actions, gen);
      this.syncActiveSnapshot(gen);
    };
    if (!this.vadClient) return finalize();
    void this.vadClient
      .flush()
      .catch(() => undefined)
      .then(finalize);
  }

  cancelUtteranceToDraft(): boolean {
    const fsm = this.fsm;
    const target = this.targets.target;
    if (!fsm || !target || this.pendingHangUp) return false;
    const { muted, phase, activeUtteranceId } = fsm.getSnapshot();
    if (muted || (phase !== "speaking" && phase !== "checking_pause")) return false;
    this.abortPause();
    const actions = fsm.cancelToDraft();
    this.capture?.pause();
    this.resumeCaptureIfLive();
    this.vadClient?.reset();
    this.syncActiveSnapshot(this.gen);
    this.turns.cancelUtterance(target, activeUtteranceId);
    for (const action of actions) {
      if (action.type === "draft") void this.turns.attachDraft(target, encodeSpeechWav(action.pcm));
    }
    return true;
  }

  hangUp(): Promise<void> {
    this.startSeq += 1;
    return this.runHangUp();
  }

  private runHangUp(): Promise<void> {
    if (this.pendingHangUp) return this.pendingHangUp;
    if (isLiveVoiceActive(this.snapshot)) {
      this.hangingUp = true;
    }
    const run = async () => {
      const { gen, fsm, capture, vadClient } = this;
      const target = this.targets.target;
      this.abortPause();
      this.spokenCall.dispose();
      if (this.hangingUp && !this.snapshot.hangingUp) {
        this.publish({ ...this.snapshot, assistantPlayback: this.spokenCall.status });
      }
      try {
        if (capture && vadClient && fsm && target && fsm.getSnapshot().phase !== "muted") {
          await capture.stop().catch(() => undefined);
          if (gen === this.gen) await vadClient.flush().catch(() => undefined);
        }
      } finally {
        if (gen === this.gen) {
          this.gen += 1;
          if (fsm && target) this.handleActions(fsm.hangUp(), gen);
          this.teardown();
          this.resetLevels();
          this.resetToIdle();
        }
      }
    };
    const pending = run().finally(() => {
      if (this.pendingHangUp !== pending) return;
      this.pendingHangUp = null;
      this.hangingUp = false;
    });
    this.pendingHangUp = pending;
    return pending;
  }

  dismissError(): void {
    if (this.snapshot.phase === "error") this.resetToIdle();
    else if (this.snapshot.error !== null) this.publish({ ...this.snapshot, error: null });
  }

  private resetToIdle(): void {
    this.targets.reset(null);
    this.mode = "text";
    this.fastAgent = false;
    this.publishReset();
  }

  private publishReset(patch?: Partial<Omit<LiveVoiceSessionSnapshot<Target>, "hangingUp">>): void {
    this.publish({ ...IDLE_SNAPSHOT, pendingSends: this.turns.pendingSends, ...patch });
  }

  private resumeMic(): void {
    this.vadClient?.reset();
    this.resumeCaptureIfLive();
  }

  private resumeCaptureIfLive(): void {
    const fsm = this.fsm;
    if (
      !this.pendingHangUp &&
      !this.spokenCall.micGated &&
      fsm &&
      !fsm.isPendingMute() &&
      !fsm.getSnapshot().muted
    ) {
      this.capture?.start();
    }
  }

  private reportError(target: Target, message: string): void {
    if (matchesLiveVoiceTarget(this.targets.shown, target.environmentId, target.threadId)) {
      this.publish({ ...this.snapshot, error: message });
    }
    this.deps.notifyError(message);
  }

  private handleActions(actions: ReadonlyArray<LiveVoiceSegmenterAction>, gen: number): void {
    const target = this.targets.target;
    if (!target) return;
    for (const action of actions) {
      if (action.type === "check_turn_endpoint") {
        if (this.pendingHangUp) continue;
        this.abortPause();
        const abort = new AbortController();
        this.pauseAbort = abort;
        const settle = (complete: boolean | null) => {
          if (gen !== this.gen || abort.signal.aborted || !this.fsm) return;
          this.handleActions(
            this.fsm.resolvePauseCheck(
              action.checkId,
              complete === null ? { kind: "error" } : { kind: "result", complete },
            ),
            gen,
          );
          this.syncActiveSnapshot(gen);
        };
        void this.deps
          .detectTurnEndpoint(
            target.environmentId,
            encodeSpeechWav(action.trailingPcm),
            abort.signal,
          )
          .then(
            (r) => settle(r.complete),
            () => settle(null),
          );
      } else if (action.type === "send") {
        if (this.mode === "spoken") this.spokenCall.stop("barge_in");
        this.turns.enqueue(
          target,
          this.mode,
          action.pcm,
          this.takeOnScreen(target, action),
          action.chunkRole,
          action.utteranceId,
          this.fastAgent,
        );
      } else {
        void this.turns.attachDraft(target, encodeSpeechWav(action.pcm));
      }
    }
  }

  private readScreen(): void {
    const target = this.targets.target;
    if (!target || !this.deps.readScreen) return;
    this.screenReadAt = nowMs();
    this.screen.record(this.deps.readScreen(target), this.screenReadAt);
  }

  private forgetScreen(): void {
    this.screen.clear();
    this.screenReadAt = -Infinity;
  }

  private takeOnScreen(
    target: Target,
    action: Extract<LiveVoiceSegmenterAction, { type: "send" }>,
  ): LiveVoiceOnScreen {
    if (action.pcm === null) {
      return {
        selections: EMPTY_PREPARED_SELECTIONS,
        screen: [],
      };
    }
    this.selectionObserver?.flush();
    this.readScreen();
    const clip = {
      startedAt: this.lastFrameAt - action.trailingMs - action.durationMs,
      durationMs: action.durationMs,
    };
    return {
      selections: this.selections.prepare({
        ...clip,
        threadKey: scopedThreadKey(scopeThreadRef(target.environmentId, target.threadId)),
        utteranceId: action.utteranceId,
      }),
      screen: this.screen.take(clip),
    };
  }

  private failSession(message: string, gen: number): void {
    if (gen !== this.gen || this.pendingHangUp) return;
    const { mode, fastAgent, fsm } = this;
    const target = this.targets.target;
    this.gen += 1;
    this.abortPause();
    if (fsm && target) this.handleActions(fsm.hangUp(), gen);
    this.failToError(mode, fastAgent, message);
  }

  private failToError(mode: LiveVoiceReplyMode, fastAgent: boolean, error: string): void {
    const target = this.targets.shown;
    this.teardown();
    this.resetLevels();
    this.publishReset({ phase: "error", mode, fastAgent, target, error });
  }

  private abortPause(): void {
    this.pauseAbort?.abort();
    this.pauseAbort = null;
  }

  private teardown(): void {
    this.sessionAbort?.abort();
    this.sessionAbort = null;
    this.abortPause();
    this.selectionObserver?.stop();
    this.selectionObserver = null;
    this.selections.clear();
    this.forgetScreen();
    this.fsm = null;
    this.spokenCall.dispose();
    this.vadClient?.dispose();
    this.vadClient = null;
    this.capture?.dispose();
    this.capture = null;
    this.targets.clearPending();
    this.releaseMic?.();
    this.releaseMic = null;
  }

  private readonly isMidUtterance = () => {
    const phase = this.fsm?.getSnapshot().phase;
    return phase === "speaking" || phase === "checking_pause";
  };

  private syncActiveSnapshot(gen: number): void {
    if (gen !== this.gen || !this.fsm || !this.targets.target) return;
    this.spokenCall.updateMicGate();
    const sending = this.turns.hasPendingFor(this.targets.target);
    this.spokenCall.setUserSpeaking(this.isMidUtterance() || sending);
    const seg = this.fsm.getSnapshot();
    const phase: LiveVoiceSessionPhase = seg.muted
      ? "muted"
      : seg.phase === "speaking" || seg.phase === "checking_pause"
        ? seg.phase
        : sending
          ? "sending"
          : "listening";
    this.publish({
      phase,
      mode: this.mode,
      fastAgent: this.fastAgent,
      target: this.targets.shown,
      hasBufferedSpeech: seg.hasBufferedSpeech,
      pendingSends: this.turns.pendingSends,
      assistantPlayback: this.spokenCall.status,
      error: this.snapshot.error,
    });
  }

  private resetLevels(): void {
    this.levelHistory.fill(0);
    notifySet(this.levelListeners);
  }

  private publish(next: Omit<LiveVoiceSessionSnapshot<Target>, "hangingUp">): void {
    this.snapshot = { ...next, hangingUp: this.hangingUp && next.phase !== "idle" };
    notifySet(this.listeners);
  }
}
