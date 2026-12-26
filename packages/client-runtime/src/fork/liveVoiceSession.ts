import { type EnvironmentId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  LiveVoiceChunkRole,
  LiveVoiceReplyMode,
} from "@t3tools/contracts/fork/voiceTurnEndpoint";
import type {
  SpokenCallInterruptReason,
  SpokenCallUtteranceId,
} from "@t3tools/contracts/fork/spokenCall";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import { type M, msg, mSource } from "gt-i18n";

import { scopedThreadKey, scopeThreadRef } from "../environment/index.ts";
import { errorDisplayMessage } from "../errors/translatable.ts";
import {
  LIVE_VOICE_BARGE_IN_MIN_SPEECH_MS,
  LiveVoiceStateMachine,
  type LiveVoiceSegmenterAction,
  type LiveVoiceSegmenterConfig,
} from "./liveVoiceStateMachine.ts";
import type { SpokenCallBridge } from "./spokenCallBridge.ts";
import type {
  SpokenCallPlaybackController,
  SpokenCallPlaybackSnapshot,
  SpokenCallPlaybackStatus,
} from "./spokenCallPlayback.ts";

const VOICE_LEVEL_HISTORY = 512;
const PLAYBACK_MIC_GATE_TAIL_MS = 150;
export type LiveVoiceSessionPhase =
  | "idle"
  | "preparing"
  | "listening"
  | "speaking"
  | "checking_pause"
  | "sending"
  | "muted"
  | "error";

/** The thread a live session talks to. Clients add what they need to send and draft there. */
export interface LiveVoiceTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly ownerKey: string;
  readonly label: string;
}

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

export interface LiveVoiceMicrophoneOwner {
  readonly stop: () => Promise<void> | void;
}

export interface LiveVoiceSessionSnapshot<Target extends LiveVoiceTarget = LiveVoiceTarget> {
  readonly phase: LiveVoiceSessionPhase;
  readonly mode: LiveVoiceReplyMode;
  readonly target: Target | null;
  /** The user has hung up; what they last said is still being collected and sent. */
  readonly hangingUp: boolean;
  readonly hasBufferedSpeech: boolean;
  readonly pendingSends: number;
  readonly assistantPlayback: SpokenCallPlaybackStatus;
  readonly error: string | null;
}

export interface LiveVoiceSessionStartOptions {
  readonly mode?: LiveVoiceReplyMode | undefined;
}

export interface LiveVoiceSessionDeps<Target extends LiveVoiceTarget = LiveVoiceTarget> {
  readonly randomUUID: () => string;
  readonly prepareEndpoint: (
    environmentId: EnvironmentId,
    signal: AbortSignal,
  ) => Promise<{ readonly earlyChunkSupported?: boolean | undefined } | void>;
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
  readonly dispatchVoiceTurn: (input: {
    readonly target: Target;
    readonly messageId: MessageId;
    readonly wav: Uint8Array<ArrayBuffer> | null;
    readonly selectedText: string | undefined;
    readonly replyMode?: LiveVoiceReplyMode | undefined;
    readonly chunkRole?: LiveVoiceChunkRole | undefined;
    readonly utteranceId?: string | undefined;
    readonly precedingMessageIds?: ReadonlyArray<MessageId> | undefined;
  }) => Promise<void>;
  readonly attachUtteranceToDraft: (
    target: Target,
    wav: Uint8Array<ArrayBuffer>,
  ) => Promise<void> | void;
  readonly readSelectedText: (ownerKey: string, target?: Target) => string | undefined;
  readonly claimMicrophone: (
    owner: LiveVoiceMicrophoneOwner,
  ) => (() => void) | Promise<(() => void) | null>;
  readonly notifyError: (message: string) => void;
  /** Puts the session's own errors in the app's language. */
  readonly translate?: M;
  readonly stopManualReadAloud?: () => void;
  readonly readPauseMicWhileSpeaking?: () => boolean;
  /** The system voice plays where echo cancellation hears it, so the user can talk over it. */
  readonly systemVoiceEchoCancelled?: boolean;
  readonly createSpokenPlayback?: (input: {
    readonly environmentId: EnvironmentId;
    readonly onStateChange: (snapshot: SpokenCallPlaybackSnapshot) => void;
    readonly onError: (message: string) => void;
  }) => Pick<
    SpokenCallPlaybackController,
    "playUtterance" | "interrupt" | "notifySettingsChanged" | "dispose"
  >;
  readonly connectSpokenCall?: (input: {
    readonly target: Target;
    readonly onPlay: (event: {
      readonly utteranceId: SpokenCallUtteranceId;
      readonly text: string;
      readonly sentences: ReadonlyArray<string>;
    }) => void;
    readonly onCancel: (event: { readonly utteranceId: SpokenCallUtteranceId }) => void;
  }) => SpokenCallBridge;
  readonly bargeInMinSpeechMs?: number | undefined;
  readonly micGateTailMs?: number | undefined;
  readonly segmenterConfig?: Partial<LiveVoiceSegmenterConfig> | undefined;
}

const IDLE_SNAPSHOT: LiveVoiceSessionSnapshot<never> = {
  phase: "idle",
  mode: "text",
  target: null,
  hangingUp: false,
  hasBufferedSpeech: false,
  pendingSends: 0,
  assistantPlayback: "idle",
  error: null,
};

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
function isLiveVoiceActive(snapshot: LiveVoiceSessionSnapshot): boolean {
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

/** One hands-free voice conversation at a time, with its microphone, pause checks and sends. */
export class LiveVoiceSessionController<Target extends LiveVoiceTarget = LiveVoiceTarget> {
  private readonly deps: LiveVoiceSessionDeps<Target>;
  private readonly listeners = new Set<() => void>();
  private readonly levelListeners = new Set<() => void>();
  private readonly levelHistory = new Float32Array(VOICE_LEVEL_HISTORY);
  private readonly micOwner: LiveVoiceMicrophoneOwner = { stop: () => this.hangUp() };

  private snapshot: LiveVoiceSessionSnapshot<Target> = IDLE_SNAPSHOT;
  private mode: LiveVoiceReplyMode = "text";
  private target: Target | null = null;
  /** Where the session moves once the audio already recorded for `target` is sent there. */
  private nextTarget: Target | null = null;
  private pendingMove: Promise<void> | null = null;
  private fsm: LiveVoiceStateMachine | null = null;
  private vadClient: LiveVoiceDetector | null = null;
  private capture: LiveVoiceCapture | null = null;
  private releaseMicrophone: (() => void) | null = null;
  private sessionAbort: AbortController | null = null;
  private pauseCheckAbort: AbortController | null = null;
  private pendingHangUp: Promise<void> | null = null;
  private hangingUp = false;
  private playback: ReturnType<
    NonNullable<LiveVoiceSessionDeps<Target>["createSpokenPlayback"]>
  > | null = null;
  private spokenCallBridge: SpokenCallBridge | null = null;
  private activeUtteranceId: SpokenCallUtteranceId | null = null;
  private assistantPlayback: SpokenCallPlaybackStatus = "idle";
  private assistantUsesSystemVoice = false;
  private micGatedForPlayback = false;
  private micGateResumeTimer: ReturnType<typeof setTimeout> | null = null;
  private sessionGeneration = 0;
  private pendingSends = 0;
  private readonly sendChains = new Map<string, Promise<void>>();
  /** Messages sent for each unfinished split utterance, or "failed" once one could not be sent. */
  private readonly splitUtterances = new Map<string, ReadonlyArray<MessageId> | "failed">();
  private readonly queuedSplits = new Set<{ id: string; wav: Uint8Array<ArrayBuffer> }>();

  constructor(deps: LiveVoiceSessionDeps<Target>) {
    this.deps = deps;
  }

  private readonly translate: M = (message) => (this.deps.translate ?? mSource)(message);

  private get shownTarget(): Target | null {
    return this.nextTarget ?? this.target;
  }

  private errorText(error: unknown, fallback: string): string {
    return errorDisplayMessage(error, this.translate) ?? this.translate(fallback);
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): LiveVoiceSessionSnapshot<Target> => this.snapshot;

  readonly subscribeLevel = (listener: () => void): (() => void) => {
    this.levelListeners.add(listener);
    return () => this.levelListeners.delete(listener);
  };

  readonly getLevelHistory = (): Float32Array => this.levelHistory;

  async start(target: Target, options?: LiveVoiceSessionStartOptions): Promise<void> {
    const mode: LiveVoiceReplyMode = options?.mode ?? "text";
    if (this.pendingHangUp) {
      await this.pendingHangUp;
    }
    if (this.snapshot.phase !== "idle") {
      await this.hangUp();
    }

    const generation = ++this.sessionGeneration;
    const release = await this.deps.claimMicrophone(this.micOwner);
    if (!release) return;
    if (generation !== this.sessionGeneration) {
      release();
      return;
    }
    this.releaseMicrophone?.();
    this.releaseMicrophone = release;

    const abort = new AbortController();
    this.sessionAbort = abort;
    this.mode = mode;
    this.target = target;
    this.nextTarget = null;
    this.assistantPlayback = "idle";
    this.assistantUsesSystemVoice = false;
    this.micGatedForPlayback = false;
    this.clearMicGateResumeTimer();
    this.resetLevels();

    let playback: ReturnType<
      NonNullable<LiveVoiceSessionDeps<Target>["createSpokenPlayback"]>
    > | null = null;
    if (mode === "spoken") {
      this.deps.stopManualReadAloud?.();
      playback =
        this.deps.createSpokenPlayback?.({
          environmentId: target.environmentId,
          onStateChange: (playbackSnapshot) => {
            if (generation !== this.sessionGeneration) return;
            this.handlePlaybackStateChange(playbackSnapshot, generation);
          },
          onError: (message) => {
            if (generation !== this.sessionGeneration) return;
            this.publish({ ...this.snapshot, error: message });
            this.deps.notifyError(message);
          },
        }) ?? null;
      this.playback = playback;
    }

    this.publish({
      phase: "preparing",
      mode,
      target,
      hasBufferedSpeech: false,
      pendingSends: this.pendingSends,
      assistantPlayback: "idle",
      error: null,
    });

    try {
      const [prepareResult, modelBytes] = await Promise.all([
        this.deps.prepareEndpoint(target.environmentId, abort.signal),
        this.deps.fetchVadModel(target.environmentId, abort.signal),
      ]);
      abort.signal.throwIfAborted();

      const bargeInThresholdMs = this.deps.bargeInMinSpeechMs ?? LIVE_VOICE_BARGE_IN_MIN_SPEECH_MS;
      const fsm = new LiveVoiceStateMachine({
        utteranceIdPrefix: `lv_${this.deps.randomUUID().slice(0, 8)}`,
        ...this.deps.segmenterConfig,
        earlyChunkEnabled: this.earlyChunkEnabled(prepareResult),
      });
      const vadClient = await this.deps.createVadClient({
        modelBytes,
        onFrames: (frames) => {
          if (generation !== this.sessionGeneration || this.fsm !== fsm) return;
          for (const frame of frames) {
            this.handleActions(fsm.pushFrame(frame.pcm, frame.speechProbability), generation);
            if (
              this.mode === "spoken" &&
              this.assistantPlayback !== "idle" &&
              !this.micGatedForPlayback &&
              fsm.getSnapshot().continuousVoicedMs >= bargeInThresholdMs
            ) {
              this.stopAssistantPlayback("barge_in");
              fsm.keepUtterance();
            }
          }
          if (this.pauseCheckAbort !== null && fsm.getSnapshot().pendingCheckId === null) {
            this.abortPauseCheck();
          }
          this.syncActiveSnapshot(generation);
        },
        onError: (message) => {
          if (generation === this.sessionGeneration) this.failSession(message, generation);
        },
      });
      if (generation !== this.sessionGeneration || abort.signal.aborted) {
        vadClient.dispose();
        return;
      }

      this.fsm = fsm;
      this.vadClient = vadClient;
      if (this.target.environmentId !== target.environmentId) {
        this.prepareEnvironment(this.target.environmentId, fsm, generation);
      }

      if (mode === "spoken" && playback && this.deps.connectSpokenCall) {
        const activePlayback = playback;
        const bridge = this.deps.connectSpokenCall({
          target,
          onPlay: (event) => {
            if (generation !== this.sessionGeneration) return;
            if (this.isUserBusyForSpokenCall()) {
              bridge.reportPlayback({
                utteranceId: event.utteranceId,
                outcome: "interrupted",
                spokenSentenceCount: 0,
                interruptReason: "barge_in",
              });
              return;
            }
            this.deps.stopManualReadAloud?.();
            this.activeUtteranceId = event.utteranceId;
            void activePlayback.playUtterance(event.sentences).then((report) => {
              if (this.activeUtteranceId === event.utteranceId) {
                this.activeUtteranceId = null;
              }
              if (this.spokenCallBridge !== bridge) return;
              bridge.reportPlayback({
                utteranceId: event.utteranceId,
                outcome: report.outcome,
                spokenSentenceCount: report.spokenSentenceCount,
                ...(report.interruptReason === undefined
                  ? {}
                  : { interruptReason: report.interruptReason }),
                ...(report.error === undefined ? {} : { error: report.error }),
              });
            });
          },
          onCancel: (event) => {
            if (generation !== this.sessionGeneration) return;
            if (this.activeUtteranceId !== event.utteranceId) return;
            this.stopAssistantPlayback("superseded");
          },
        });
        this.spokenCallBridge = bridge;
        bridge.setUserSpeaking(this.isUserBusyForSpokenCall());
      }

      const capture = await this.deps.startCapture({
        mode,
        signal: abort.signal,
        onPcm: (pcm) => {
          if (
            generation !== this.sessionGeneration ||
            this.micGatedForPlayback ||
            this.fsm?.getSnapshot().muted
          ) {
            return;
          }
          vadClient.feedPcm(pcm);
        },
        onLevel: (level) => {
          if (generation !== this.sessionGeneration) return;
          const suppressed = this.micGatedForPlayback || this.fsm?.getSnapshot().muted;
          this.pushLevel(suppressed ? 0 : level);
        },
        onError: (failure) => {
          if (generation === this.sessionGeneration) {
            this.failSession(
              failure.message || this.translate(msg("Microphone processing failed.")),
              generation,
            );
          }
        },
      });
      if (generation !== this.sessionGeneration || abort.signal.aborted) {
        capture.dispose();
        vadClient.dispose();
        return;
      }

      this.capture = capture;
      this.syncActiveSnapshot(generation);
    } catch (error) {
      if (generation !== this.sessionGeneration || abort.signal.aborted) return;
      const failedTarget = this.shownTarget;
      this.teardownResources();
      this.publish({
        phase: "error",
        mode,
        target: failedTarget,
        hasBufferedSpeech: false,
        pendingSends: this.pendingSends,
        assistantPlayback: "idle",
        error: this.errorText(error, msg("Could not start live voice.")),
      });
    }
  }

  /**
   * Moves live voice to another thread. What was said so far is sent to the thread it was said
   * in, and the microphone stays open. A spoken call stays with its thread. Settles once the
   * earlier thread's last send is counted in `pendingSends`.
   */
  async retarget(next: Target): Promise<void> {
    const current = this.shownTarget;
    if (this.mode !== "text" || !current || !isLiveVoiceActive(this.snapshot)) return;
    if (matchesLiveVoiceTarget(current, next.environmentId, next.threadId)) return;

    const { fsm, vadClient, sessionGeneration: generation } = this;
    if (!fsm || !vadClient) {
      this.target = next;
      this.publish({ ...this.snapshot, target: next, error: null });
      return;
    }

    this.nextTarget = next;
    this.publish({ ...this.snapshot, target: next, error: null });
    this.pendingMove ??= vadClient
      .flush()
      .catch(() => undefined)
      .then(() => {
        const previous = this.target;
        const target = this.nextTarget;
        if (generation !== this.sessionGeneration || this.fsm !== fsm || !previous || !target) {
          return;
        }
        this.nextTarget = null;
        this.pendingMove = null;
        if (matchesLiveVoiceTarget(previous, target.environmentId, target.threadId)) return;
        this.abortPauseCheck();
        this.handleActions(fsm.finishUtterance(), generation);
        this.target = target;
        if (this.capture) this.syncActiveSnapshot(generation);
        if (target.environmentId !== previous.environmentId) {
          this.prepareEnvironment(target.environmentId, fsm, generation);
        }
      });
    await this.pendingMove;
  }

  private earlyChunkEnabled(
    prepared: { readonly earlyChunkSupported?: boolean | undefined } | void,
  ): boolean {
    return this.deps.segmenterConfig?.earlyChunkEnabled ?? prepared?.earlyChunkSupported === true;
  }

  private prepareEnvironment(
    environmentId: EnvironmentId,
    fsm: LiveVoiceStateMachine,
    generation: number,
  ): void {
    const signal = this.sessionAbort?.signal;
    if (!signal) return;
    const isCurrent = () =>
      generation === this.sessionGeneration &&
      this.fsm === fsm &&
      this.target?.environmentId === environmentId;
    fsm.setEarlyChunkEnabled(this.earlyChunkEnabled());
    void this.deps.prepareEndpoint(environmentId, signal).then(
      (prepared) => {
        if (isCurrent()) fsm.setEarlyChunkEnabled(this.earlyChunkEnabled(prepared));
      },
      (error) => {
        if (!isCurrent()) return;
        this.failSession(this.errorText(error, msg("Could not start live voice.")), generation);
      },
    );
  }

  stopAssistantPlayback(reason: SpokenCallInterruptReason = "manual_stop"): boolean {
    if (this.mode !== "spoken" || this.pendingHangUp) return false;
    const wasActive =
      this.assistantPlayback !== "idle" ||
      this.micGatedForPlayback ||
      this.activeUtteranceId !== null;
    if (!wasActive) return false;
    this.activeUtteranceId = null;
    this.playback?.interrupt(reason);
    this.assistantPlayback = "idle";
    this.assistantUsesSystemVoice = false;
    this.releaseMicGateNow(this.sessionGeneration);
    if (this.fsm && this.target) {
      this.syncActiveSnapshot(this.sessionGeneration);
    }
    return true;
  }

  notifySpeechSettingsChanged(): void {
    if (this.mode !== "spoken" || !this.target) return;
    this.playback?.notifySettingsChanged();
    const generation = this.sessionGeneration;
    this.updatePlaybackMicGate(generation, false);
  }

  toggleMute(): void {
    const fsm = this.fsm;
    if (!fsm || !this.target || this.pendingHangUp) return;
    const generation = this.sessionGeneration;
    const { muted } = fsm.getSnapshot();
    this.abortPauseCheck();
    if (fsm.isPendingMute()) {
      if (muted) fsm.setMuted(false);
      else fsm.beginMute();
      this.syncActiveSnapshot(generation);
      return;
    }
    if (muted) {
      const actions = fsm.setMuted(false);
      this.vadClient?.reset();
      if (!this.micGatedForPlayback) {
        this.capture?.start();
      }
      this.handleActions(actions, generation);
      this.syncActiveSnapshot(generation);
      return;
    }

    this.capture?.pause();
    this.resetLevels();
    fsm.beginMute();
    this.syncActiveSnapshot(generation);

    const finalizeMute = () => {
      if (generation !== this.sessionGeneration || this.pendingHangUp || this.fsm !== fsm) {
        return;
      }
      const actions = fsm.finishMute();
      this.vadClient?.reset();
      if (!fsm.getSnapshot().muted && !this.micGatedForPlayback) {
        this.capture?.start();
      }
      this.handleActions(actions, generation);
      this.syncActiveSnapshot(generation);
    };

    const vadClient = this.vadClient;
    if (!vadClient) {
      finalizeMute();
      return;
    }
    void vadClient
      .flush()
      .catch(() => undefined)
      .then(finalizeMute);
  }

  cancelUtteranceToDraft(): boolean {
    const fsm = this.fsm;
    const target = this.target;
    if (!fsm || !target || this.pendingHangUp) return false;
    const { muted, phase, activeUtteranceId } = fsm.getSnapshot();
    if (muted || (phase !== "speaking" && phase !== "checking_pause")) return false;
    const generation = this.sessionGeneration;
    this.abortPauseCheck();
    if (activeUtteranceId !== null) this.recordSplitUtterance(activeUtteranceId, "failed");
    const actions = fsm.cancelToDraft();
    this.capture?.pause();
    if (!this.micGatedForPlayback && !fsm.isPendingMute()) {
      this.capture?.start();
    }
    this.vadClient?.reset();
    this.syncActiveSnapshot(generation);
    for (const clip of this.queuedSplits) {
      if (clip.id === activeUtteranceId && this.queuedSplits.delete(clip))
        void this.attachDraftOrNotify(target, clip.wav);
    }
    for (const action of actions) {
      if (action.type !== "draft") continue;
      void this.attachDraftOrNotify(target, encodeSpeechWav(action.pcm));
    }
    return true;
  }

  async hangUp(): Promise<void> {
    if (this.pendingHangUp) {
      await this.pendingHangUp;
      return;
    }
    if (isLiveVoiceActive(this.snapshot)) {
      this.hangingUp = true;
      this.publish(this.snapshot);
    }
    const runHangUp = async () => {
      const generation = this.sessionGeneration;
      const fsm = this.fsm;
      const target = this.target;
      const capture = this.capture;
      const vadClient = this.vadClient;

      this.abortPauseCheck();
      this.clearMicGateResumeTimer();
      const pendingUtteranceId = this.activeUtteranceId;
      this.activeUtteranceId = null;
      const interruptedCount = this.playback?.interrupt("hang_up");
      if (pendingUtteranceId !== null && interruptedCount !== undefined) {
        this.spokenCallBridge?.reportPlayback({
          utteranceId: pendingUtteranceId,
          outcome: "interrupted",
          spokenSentenceCount: interruptedCount,
          interruptReason: "hang_up",
        });
      }
      this.playback?.dispose();
      this.playback = null;
      this.spokenCallBridge?.dispose();
      this.spokenCallBridge = null;
      this.assistantPlayback = "idle";
      this.assistantUsesSystemVoice = false;
      this.micGatedForPlayback = false;

      try {
        if (capture && vadClient && fsm && target && fsm.getSnapshot().phase !== "muted") {
          await capture.stop().catch(() => undefined);
          if (generation === this.sessionGeneration) {
            await vadClient.flush().catch(() => undefined);
          }
        }
      } finally {
        if (generation === this.sessionGeneration) {
          this.sessionGeneration += 1;
          if (fsm && target) {
            this.handleActions(fsm.hangUp(), generation);
          }
          this.teardownResources();
          this.target = null;
          this.mode = "text";
          this.resetLevels();
          this.publish({
            phase: "idle",
            mode: "text",
            target: null,
            hasBufferedSpeech: false,
            pendingSends: this.pendingSends,
            assistantPlayback: "idle",
            error: null,
          });
        }
      }
    };

    const pending = runHangUp().finally(() => {
      if (this.pendingHangUp !== pending) return;
      this.pendingHangUp = null;
      this.hangingUp = false;
    });
    this.pendingHangUp = pending;
    await pending;
  }

  dismissError(): void {
    if (this.snapshot.phase === "error") {
      this.target = null;
      this.mode = "text";
      this.publish({ ...IDLE_SNAPSHOT, pendingSends: this.pendingSends });
    } else if (this.snapshot.error !== null) {
      this.publish({ ...this.snapshot, error: null });
    }
  }

  private handlePlaybackStateChange(
    playbackSnapshot: SpokenCallPlaybackSnapshot,
    generation: number,
  ): void {
    if (generation !== this.sessionGeneration) return;
    this.assistantPlayback = playbackSnapshot.status;
    this.assistantUsesSystemVoice = playbackSnapshot.usesSystemVoice;
    this.updatePlaybackMicGate(generation, false);
    if (this.fsm && this.target) {
      this.syncActiveSnapshot(generation);
    }
  }

  private updatePlaybackMicGate(generation: number, immediateRelease: boolean): void {
    if (generation !== this.sessionGeneration) return;
    const fsmPhase = this.fsm?.getSnapshot().phase;
    const userMidUtterance = fsmPhase === "speaking" || fsmPhase === "checking_pause";
    const pauseMicEnabled = this.deps.readPauseMicWhileSpeaking?.() === true;
    const uncancelledVoice =
      this.assistantUsesSystemVoice && this.deps.systemVoiceEchoCancelled !== true;
    const shouldGate =
      this.mode === "spoken" &&
      this.assistantPlayback === "speaking" &&
      (uncancelledVoice || pauseMicEnabled) &&
      !userMidUtterance;

    if (shouldGate) {
      this.clearMicGateResumeTimer();
      if (!this.micGatedForPlayback) {
        this.micGatedForPlayback = true;
        if (!this.fsm?.getSnapshot().muted && !this.fsm?.isPendingMute()) {
          this.capture?.pause();
          this.vadClient?.reset();
          this.resetLevels();
        }
      }
      return;
    }

    if (!this.micGatedForPlayback) return;

    if (immediateRelease) {
      this.releaseMicGateNow(generation);
      return;
    }

    this.clearMicGateResumeTimer();
    const tailMs = this.deps.micGateTailMs ?? PLAYBACK_MIC_GATE_TAIL_MS;
    if (tailMs <= 0) {
      this.releaseMicGateNow(generation);
      return;
    }
    // oxlint-disable-next-line effecttsgo/global-timers -- the controller runs outside Effect
    this.micGateResumeTimer = setTimeout(() => {
      this.micGateResumeTimer = null;
      this.releaseMicGateNow(generation);
    }, tailMs);
  }

  private releaseMicGateNow(generation: number): void {
    this.clearMicGateResumeTimer();
    if (!this.micGatedForPlayback) return;
    this.micGatedForPlayback = false;
    if (generation !== this.sessionGeneration || this.pendingHangUp) return;
    if (this.fsm?.isPendingMute()) return;
    this.vadClient?.reset();
    if (this.fsm && !this.fsm.getSnapshot().muted) {
      this.capture?.start();
    }
  }

  private clearMicGateResumeTimer(): void {
    if (this.micGateResumeTimer !== null) {
      clearTimeout(this.micGateResumeTimer);
      this.micGateResumeTimer = null;
    }
  }

  private async attachDraftOrNotify(target: Target, wav: Uint8Array<ArrayBuffer>): Promise<void> {
    try {
      await this.deps.attachUtteranceToDraft(target, wav);
    } catch (error) {
      this.reportError(target, this.errorText(error, msg("Could not save draft voice recording.")));
    }
  }

  private reportError(target: Target, message: string): void {
    if (matchesLiveVoiceTarget(this.shownTarget, target.environmentId, target.threadId)) {
      this.publish({ ...this.snapshot, error: message });
    }
    this.deps.notifyError(message);
  }

  private handleActions(
    actions: ReadonlyArray<LiveVoiceSegmenterAction>,
    generation: number,
  ): void {
    const target = this.target;
    if (!target) return;
    for (const action of actions) {
      if (action.type === "check_turn_endpoint") {
        if (!this.pendingHangUp) {
          this.runPauseCheck(target.environmentId, action.checkId, action.trailingPcm, generation);
        }
      } else if (action.type === "send") {
        this.enqueueSend(target, action.pcm, action.chunkRole, action.utteranceId);
      } else if (action.type === "draft") {
        void this.attachDraftOrNotify(target, encodeSpeechWav(action.pcm));
      }
    }
  }

  private runPauseCheck(
    environmentId: EnvironmentId,
    checkId: number,
    trailingPcm: Float32Array,
    generation: number,
  ): void {
    this.abortPauseCheck();
    const abort = new AbortController();
    this.pauseCheckAbort = abort;

    void this.deps
      .detectTurnEndpoint(environmentId, encodeSpeechWav(trailingPcm), abort.signal)
      .then(
        (result) => {
          if (generation !== this.sessionGeneration || abort.signal.aborted || !this.fsm) return;
          const actions = this.fsm.resolvePauseCheck(checkId, {
            kind: "result",
            complete: result.complete,
          });
          this.handleActions(actions, generation);
          this.syncActiveSnapshot(generation);
        },
        () => {
          if (generation !== this.sessionGeneration || abort.signal.aborted || !this.fsm) return;
          const actions = this.fsm.resolvePauseCheck(checkId, { kind: "error" });
          this.handleActions(actions, generation);
          this.syncActiveSnapshot(generation);
        },
      );
  }

  private recordSplitUtterance(
    utteranceId: string,
    state: ReadonlyArray<MessageId> | "failed",
  ): void {
    if (this.splitUtterances.get(utteranceId) === "failed") return;
    this.splitUtterances.set(utteranceId, state);
    if (this.splitUtterances.size > 32) {
      const oldest = this.splitUtterances.keys().next().value;
      if (oldest !== undefined) {
        this.splitUtterances.delete(oldest);
      }
    }
  }

  private enqueueSend(
    target: Target,
    pcm: Float32Array | null,
    chunkRole?: LiveVoiceChunkRole | undefined,
    utteranceId?: string | undefined,
  ): void {
    const replyMode = this.mode;
    if (replyMode === "spoken" && this.assistantPlayback !== "idle") {
      this.stopAssistantPlayback("barge_in");
    }
    const wav = pcm === null ? null : encodeSpeechWav(pcm);
    const selectedText = this.deps.readSelectedText(target.ownerKey, target);
    this.pendingSends += 1;
    this.spokenCallBridge?.setUserSpeaking(true);
    this.publish({
      ...this.snapshot,
      pendingSends: this.pendingSends,
      phase:
        this.snapshot.phase === "listening" || this.snapshot.phase === "checking_pause"
          ? "sending"
          : this.snapshot.phase,
    });

    const clip =
      chunkRole === "preliminary" && utteranceId && wav ? { id: utteranceId, wav } : null;
    if (clip) this.queuedSplits.add(clip);
    const queueKey = scopedThreadKey(scopeThreadRef(target.environmentId, target.threadId));
    const prevChain = this.sendChains.get(queueKey) ?? Promise.resolve();
    const nextChain = prevChain
      .then(async () => {
        if (clip && !this.queuedSplits.delete(clip)) return;
        const preceding =
          utteranceId === undefined ? undefined : this.splitUtterances.get(utteranceId);
        if (utteranceId !== undefined && chunkRole === "final") {
          this.splitUtterances.delete(utteranceId);
        }
        if (preceding === "failed") {
          if (wav !== null) await this.attachDraftOrNotify(target, wav);
          return;
        }

        const messageId = MessageId.make(this.deps.randomUUID());
        try {
          await this.deps.dispatchVoiceTurn({
            target,
            messageId,
            wav,
            selectedText,
            replyMode,
            ...(chunkRole === undefined ? {} : { chunkRole }),
            ...(utteranceId === undefined ? {} : { utteranceId }),
            ...(preceding === undefined ? {} : { precedingMessageIds: preceding }),
          });
          if (utteranceId !== undefined && chunkRole === "preliminary") {
            this.recordSplitUtterance(utteranceId, [...(preceding ?? []), messageId]);
          }
        } catch (error) {
          if (utteranceId !== undefined && chunkRole === "preliminary") {
            this.recordSplitUtterance(utteranceId, "failed");
          }
          let message = this.errorText(error, msg("Could not send live voice message."));
          if (wav !== null) {
            try {
              await this.deps.attachUtteranceToDraft(target, wav);
              message = `${message} ${this.translate(msg("Saved recording as a draft attachment."))}`;
            } catch (draftError) {
              const draftReason = this.errorText(
                draftError,
                msg("Could not save draft voice recording."),
              );
              message = `${message} ${draftReason}`;
            }
          }
          this.reportError(target, message);
        }
      })
      .finally(() => {
        if (this.sendChains.get(queueKey) === nextChain) {
          this.sendChains.delete(queueKey);
        }
        this.pendingSends = Math.max(0, this.pendingSends - 1);
        if (this.fsm && this.target) {
          this.syncActiveSnapshot(this.sessionGeneration);
        } else {
          this.publish({ ...this.snapshot, pendingSends: this.pendingSends });
        }
      });
    this.sendChains.set(queueKey, nextChain);
  }

  private failSession(message: string, generation: number): void {
    if (generation !== this.sessionGeneration || this.pendingHangUp) return;
    const target = this.target;
    const failedTarget = this.shownTarget;
    const mode = this.mode;
    const fsm = this.fsm;
    this.sessionGeneration += 1;
    this.abortPauseCheck();
    if (fsm && target) {
      this.handleActions(fsm.hangUp(), generation);
    }
    this.teardownResources();
    this.resetLevels();
    this.publish({
      phase: "error",
      mode,
      target: failedTarget,
      hasBufferedSpeech: false,
      pendingSends: this.pendingSends,
      assistantPlayback: "idle",
      error: message,
    });
  }

  private abortPauseCheck(): void {
    this.pauseCheckAbort?.abort();
    this.pauseCheckAbort = null;
  }

  private teardownResources(): void {
    this.sessionAbort?.abort();
    this.sessionAbort = null;
    this.abortPauseCheck();
    this.clearMicGateResumeTimer();
    this.activeUtteranceId = null;
    this.playback?.dispose();
    this.playback = null;
    this.spokenCallBridge?.dispose();
    this.spokenCallBridge = null;
    this.assistantPlayback = "idle";
    this.assistantUsesSystemVoice = false;
    this.micGatedForPlayback = false;
    this.vadClient?.dispose();
    this.vadClient = null;
    this.capture?.dispose();
    this.capture = null;
    this.fsm = null;
    this.nextTarget = null;
    this.pendingMove = null;
    this.releaseMicrophone?.();
    this.releaseMicrophone = null;
  }

  private isUserBusyForSpokenCall(): boolean {
    const segPhase = this.fsm?.getSnapshot().phase;
    const hasPendingSendForTarget =
      this.target !== null &&
      this.sendChains.has(
        scopedThreadKey(scopeThreadRef(this.target.environmentId, this.target.threadId)),
      );
    return segPhase === "speaking" || segPhase === "checking_pause" || hasPendingSendForTarget;
  }

  private syncActiveSnapshot(generation: number): void {
    if (generation !== this.sessionGeneration || !this.fsm || !this.target) return;
    this.updatePlaybackMicGate(generation, false);
    this.spokenCallBridge?.setUserSpeaking(this.isUserBusyForSpokenCall());
    const seg = this.fsm.getSnapshot();
    const phase: LiveVoiceSessionPhase = seg.muted
      ? "muted"
      : seg.phase === "speaking"
        ? "speaking"
        : seg.phase === "checking_pause"
          ? "checking_pause"
          : this.pendingSends > 0
            ? "sending"
            : "listening";
    this.publish({
      phase,
      mode: this.mode,
      target: this.shownTarget,
      hasBufferedSpeech: seg.hasBufferedSpeech,
      pendingSends: this.pendingSends,
      assistantPlayback: this.assistantPlayback,
      error: this.snapshot.error,
    });
  }

  private pushLevel(level: number): void {
    this.levelHistory.copyWithin(0, 1);
    this.levelHistory[VOICE_LEVEL_HISTORY - 1] = level;
    for (const listener of this.levelListeners) listener();
  }

  private resetLevels(): void {
    this.levelHistory.fill(0);
    for (const listener of this.levelListeners) listener();
  }

  private publish(next: Omit<LiveVoiceSessionSnapshot<Target>, "hangingUp">): void {
    this.snapshot = { ...next, hangingUp: this.hangingUp && next.phase !== "idle" };
    for (const listener of this.listeners) listener();
  }
}
