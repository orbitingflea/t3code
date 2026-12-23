import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  LiveVoiceStateMachine,
  type LiveVoiceSegmenterAction,
  type LiveVoiceSegmenterConfig,
} from "@t3tools/client-runtime/fork/live-voice-state-machine";
import type {
  EnvironmentId,
  LiveVoiceChunkRole,
  MessageId,
  ModelSelection,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import { encodeSpeechWav } from "@t3tools/shared/speech";

import type { ComposerThreadTarget } from "../../composerDraftStore";
import { newMessageId, randomUUID } from "../../lib/utils";
import type {
  BrowserPcmStream,
  PrepareBrowserPcmStreamInput,
} from "../../speech/browserPcmCapture";
import type { VoiceMicrophoneOwner } from "../../speech/voiceInputSession";
import type { startComposerTurn } from "../../state/threads";
import { createDefaultLiveVoiceSessionDeps, errorText } from "./liveVoiceDelivery";
import type { CreateSileroVadClientOptions, SileroVadClient } from "./sileroVadClient";

const VOICE_LEVEL_HISTORY = 512;

export type LiveVoiceSessionPhase =
  | "idle"
  | "preparing"
  | "listening"
  | "speaking"
  | "checking_pause"
  | "sending"
  | "muted"
  | "error";

export interface LiveVoiceSendOptions {
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly titleSeed?: string | undefined;
  readonly bootstrap?: Parameters<typeof startComposerTurn.run>[1]["input"]["bootstrap"];
  readonly onDispatched?: () => void;
}

export interface LiveVoiceTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly ownerKey: string;
  readonly label: string;
  readonly draftTarget: ComposerThreadTarget;
  readonly open: () => void;
  readonly readSendOptions: () => LiveVoiceSendOptions | null;
}

export interface LiveVoiceSessionSnapshot {
  readonly phase: LiveVoiceSessionPhase;
  readonly target: LiveVoiceTarget | null;
  readonly hasBufferedSpeech: boolean;
  readonly pendingSends: number;
  readonly error: string | null;
}

export interface LiveVoiceSessionDeps {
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
  readonly createVadClient: (options: CreateSileroVadClientOptions) => Promise<SileroVadClient>;
  readonly startCapture: (
    input: Omit<PrepareBrowserPcmStreamInput, "getMicrophoneId">,
  ) => Promise<BrowserPcmStream>;
  readonly dispatchVoiceTurn: (input: {
    readonly target: LiveVoiceTarget;
    readonly messageId: MessageId;
    readonly wav: Uint8Array<ArrayBuffer> | null;
    readonly selectedText: string | undefined;
    readonly chunkRole?: LiveVoiceChunkRole | undefined;
    readonly utteranceId?: string | undefined;
    readonly precedingMessageIds?: ReadonlyArray<MessageId> | undefined;
  }) => Promise<void>;
  readonly attachUtteranceToDraft: (target: LiveVoiceTarget, wav: Uint8Array<ArrayBuffer>) => void;
  readonly readSelectedText: (ownerKey: string, target?: LiveVoiceTarget) => string | undefined;
  readonly claimMicrophone: (
    owner: VoiceMicrophoneOwner,
  ) => (() => void) | Promise<(() => void) | null>;
  readonly notifyError: (message: string) => void;
  readonly segmenterConfig?: Partial<LiveVoiceSegmenterConfig> | undefined;
}

const IDLE_SNAPSHOT: LiveVoiceSessionSnapshot = {
  phase: "idle",
  target: null,
  hasBufferedSpeech: false,
  pendingSends: 0,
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

export class LiveVoiceSessionController {
  private readonly deps: LiveVoiceSessionDeps;
  private readonly listeners = new Set<() => void>();
  private readonly levelListeners = new Set<() => void>();
  private readonly levelHistory = new Float32Array(VOICE_LEVEL_HISTORY);
  private readonly micOwner: VoiceMicrophoneOwner = { stop: () => this.hangUp() };

  private snapshot: LiveVoiceSessionSnapshot = IDLE_SNAPSHOT;
  private target: LiveVoiceTarget | null = null;
  private fsm: LiveVoiceStateMachine | null = null;
  private vadClient: SileroVadClient | null = null;
  private capture: BrowserPcmStream | null = null;
  private releaseMicrophone: (() => void) | null = null;
  private sessionAbort: AbortController | null = null;
  private pauseCheckAbort: AbortController | null = null;
  private pendingHangUp: Promise<void> | null = null;
  private sessionGeneration = 0;
  private pendingSends = 0;
  private readonly sendChains = new Map<string, Promise<void>>();
  /** Messages sent for each unfinished split utterance, or "failed" once one could not be sent. */
  private readonly splitUtterances = new Map<string, ReadonlyArray<MessageId> | "failed">();

  constructor(deps?: Partial<LiveVoiceSessionDeps>) {
    this.deps = { ...createDefaultLiveVoiceSessionDeps(), ...deps };
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): LiveVoiceSessionSnapshot => this.snapshot;

  readonly subscribeLevel = (listener: () => void): (() => void) => {
    this.levelListeners.add(listener);
    return () => this.levelListeners.delete(listener);
  };

  readonly getLevelHistory = (): Float32Array => this.levelHistory;

  async start(target: LiveVoiceTarget): Promise<void> {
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
    this.target = target;
    this.resetLevels();
    this.publish({
      phase: "preparing",
      target,
      hasBufferedSpeech: false,
      pendingSends: this.pendingSends,
      error: null,
    });

    try {
      const [prepareResult, modelBytes] = await Promise.all([
        this.deps.prepareEndpoint(target.environmentId, abort.signal),
        this.deps.fetchVadModel(target.environmentId, abort.signal),
      ]);
      abort.signal.throwIfAborted();

      const earlyChunkEnabled =
        this.deps.segmenterConfig?.earlyChunkEnabled ?? prepareResult?.earlyChunkSupported === true;
      const fsm = new LiveVoiceStateMachine({
        utteranceIdPrefix: `lv_${randomUUID().slice(0, 8)}`,
        ...this.deps.segmenterConfig,
        earlyChunkEnabled,
      });
      const vadClient = await this.deps.createVadClient({
        modelBytes,
        onFrames: (frames) => {
          if (generation !== this.sessionGeneration || this.fsm !== fsm) return;
          for (const frame of frames) {
            this.handleActions(fsm.pushFrame(frame.pcm, frame.speechProbability), generation);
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

      const capture = await this.deps.startCapture({
        signal: abort.signal,
        onPcm: (pcm) => {
          if (
            generation !== this.sessionGeneration ||
            this.fsm?.isPendingMute() ||
            this.fsm?.getSnapshot().phase === "muted"
          ) {
            return;
          }
          vadClient.feedPcm(pcm);
        },
        onLevel: (level) => {
          if (generation !== this.sessionGeneration) return;
          this.pushLevel(
            this.fsm?.isPendingMute() || this.fsm?.getSnapshot().phase === "muted" ? 0 : level,
          );
        },
        onError: (failure) => {
          if (generation === this.sessionGeneration) {
            this.failSession(failure.message || "Microphone processing failed.", generation);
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
      this.teardownResources();
      this.publish({
        phase: "error",
        target,
        hasBufferedSpeech: false,
        pendingSends: this.pendingSends,
        error: errorText(error, "Could not start live voice."),
      });
    }
  }

  toggleMute(): void {
    const fsm = this.fsm;
    if (!fsm || !this.target || this.pendingHangUp) return;
    const generation = this.sessionGeneration;
    const nextMuted = fsm.getSnapshot().phase !== "muted";
    this.abortPauseCheck();
    if (fsm.isPendingMute()) {
      if (nextMuted) {
        fsm.beginMute();
      } else {
        fsm.setMuted(false);
      }
      this.syncActiveSnapshot(generation);
      return;
    }
    if (!nextMuted) {
      const actions = fsm.setMuted(false);
      this.vadClient?.reset();
      this.capture?.start();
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
      if (fsm.getSnapshot().phase !== "muted") {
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
    const phase = fsm.getSnapshot().phase;
    if (phase !== "speaking" && phase !== "checking_pause") return false;
    const generation = this.sessionGeneration;
    this.abortPauseCheck();
    const actions = fsm.cancelToDraft();
    this.capture?.pause();
    this.capture?.start();
    this.vadClient?.reset();
    this.syncActiveSnapshot(generation);
    for (const action of actions) {
      if (action.type === "draft") {
        this.attachDraftOrNotify(target, action.pcm);
      }
    }
    return true;
  }

  async hangUp(): Promise<void> {
    if (this.pendingHangUp) {
      await this.pendingHangUp;
      return;
    }
    const runHangUp = async () => {
      const generation = this.sessionGeneration;
      const fsm = this.fsm;
      const target = this.target;
      const capture = this.capture;
      const vadClient = this.vadClient;

      this.abortPauseCheck();
      try {
        if (
          capture &&
          vadClient &&
          fsm &&
          target &&
          (fsm.getSnapshot().phase !== "muted" || fsm.isPendingMute())
        ) {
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
          this.resetLevels();
          this.publish({
            phase: "idle",
            target: null,
            hasBufferedSpeech: false,
            pendingSends: this.pendingSends,
            error: null,
          });
        }
      }
    };

    const pending = runHangUp().finally(() => {
      if (this.pendingHangUp === pending) this.pendingHangUp = null;
    });
    this.pendingHangUp = pending;
    await pending;
  }

  dismissError(): void {
    if (this.snapshot.phase === "error") {
      this.target = null;
      this.publish({ ...IDLE_SNAPSHOT, pendingSends: this.pendingSends });
    } else if (this.snapshot.error !== null) {
      this.publish({ ...this.snapshot, error: null });
    }
  }

  private attachDraftOrNotify(target: LiveVoiceTarget, pcm: Float32Array): void {
    try {
      this.deps.attachUtteranceToDraft(target, encodeSpeechWav(pcm));
    } catch (error) {
      const message = errorText(error, "Could not save draft voice recording.");
      this.publish({ ...this.snapshot, error: message });
      this.deps.notifyError(message);
    }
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
        this.attachDraftOrNotify(target, action.pcm);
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
    this.splitUtterances.set(utteranceId, state);
    if (this.splitUtterances.size > 32) {
      const oldest = this.splitUtterances.keys().next().value;
      if (oldest !== undefined) {
        this.splitUtterances.delete(oldest);
      }
    }
  }

  private enqueueSend(
    target: LiveVoiceTarget,
    pcm: Float32Array | null,
    chunkRole?: LiveVoiceChunkRole | undefined,
    utteranceId?: string | undefined,
  ): void {
    const wav = pcm === null ? null : encodeSpeechWav(pcm);
    const selectedText = this.deps.readSelectedText(target.ownerKey, target);
    this.pendingSends += 1;
    this.publish({
      ...this.snapshot,
      pendingSends: this.pendingSends,
      phase:
        this.snapshot.phase === "listening" || this.snapshot.phase === "checking_pause"
          ? "sending"
          : this.snapshot.phase,
    });

    const queueKey = scopedThreadKey(scopeThreadRef(target.environmentId, target.threadId));
    const prevChain = this.sendChains.get(queueKey) ?? Promise.resolve();
    const nextChain = prevChain
      .then(async () => {
        const preceding =
          utteranceId === undefined ? undefined : this.splitUtterances.get(utteranceId);
        if (utteranceId !== undefined && chunkRole === "final") {
          this.splitUtterances.delete(utteranceId);
        }
        if (preceding === "failed") {
          if (wav !== null) {
            try {
              this.deps.attachUtteranceToDraft(target, wav);
            } catch (draftError) {
              const message = errorText(draftError, "Could not save draft voice recording.");
              if (matchesLiveVoiceTarget(this.target, target.environmentId, target.threadId)) {
                this.publish({ ...this.snapshot, error: message });
              }
              this.deps.notifyError(message);
            }
          }
          return;
        }

        const messageId = newMessageId();
        try {
          await this.deps.dispatchVoiceTurn({
            target,
            messageId,
            wav,
            selectedText,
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
          let message = errorText(error, "Could not send live voice message.");
          if (wav !== null) {
            try {
              this.deps.attachUtteranceToDraft(target, wav);
              message = `${message} Saved recording as a draft attachment.`;
            } catch (draftError) {
              const draftReason = errorText(draftError, "Could not save draft voice recording.");
              message = `${message} ${draftReason}`;
            }
          }
          if (matchesLiveVoiceTarget(this.target, target.environmentId, target.threadId)) {
            this.publish({ ...this.snapshot, error: message });
          }
          this.deps.notifyError(message);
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
      target,
      hasBufferedSpeech: false,
      pendingSends: this.pendingSends,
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
    this.vadClient?.dispose();
    this.vadClient = null;
    this.capture?.dispose();
    this.capture = null;
    this.fsm = null;
    this.releaseMicrophone?.();
    this.releaseMicrophone = null;
  }

  private syncActiveSnapshot(generation: number): void {
    if (generation !== this.sessionGeneration || !this.fsm || !this.target) return;
    const seg = this.fsm.getSnapshot();
    const phase: LiveVoiceSessionPhase =
      seg.phase === "muted"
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
      target: this.target,
      hasBufferedSpeech: seg.hasBufferedSpeech,
      pendingSends: this.pendingSends,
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

  private publish(next: LiveVoiceSessionSnapshot): void {
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }
}

export const liveVoiceSession = new LiveVoiceSessionController();
