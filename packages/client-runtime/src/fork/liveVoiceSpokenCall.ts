import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  SpokenCallInterruptReason,
  SpokenCallUtteranceId,
} from "@t3tools/contracts/fork/spokenCall";

import { LIVE_VOICE_BARGE_IN_MIN_SPEECH_MS } from "./liveVoiceStateMachine.ts";
import type { SpokenCallBridge } from "./spokenCallBridge.ts";
import type {
  SpokenCallPlaybackController,
  SpokenCallPlaybackSnapshot,
  SpokenCallPlaybackStatus,
} from "./spokenCallPlayback.ts";

const PLAYBACK_MIC_GATE_TAIL_MS = 150;

export interface LiveVoiceSpokenCallDeps<Target> {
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
}

interface SpokenCallHost {
  readonly isUserMidUtterance: () => boolean;
  readonly isUserBusy: () => boolean;
  readonly onMicGateChange: (gated: boolean) => void;
  readonly onStateChange: () => void;
  readonly onError: (message: string) => void;
}

export class LiveVoiceSpokenCall<Target> {
  private readonly deps: LiveVoiceSpokenCallDeps<Target>;
  private readonly host: SpokenCallHost;
  private playback: ReturnType<
    NonNullable<LiveVoiceSpokenCallDeps<Target>["createSpokenPlayback"]>
  > | null = null;
  private bridge: SpokenCallBridge | null = null;
  private activeUtterance: {
    readonly id: SpokenCallUtteranceId;
    reported: boolean;
  } | null = null;
  private usesSystemVoice = false;
  private micGateTimer: ReturnType<typeof setTimeout> | null = null;
  private generation = 0;
  status: SpokenCallPlaybackStatus = "idle";
  micGated = false;

  constructor(deps: LiveVoiceSpokenCallDeps<Target>, host: SpokenCallHost) {
    this.deps = deps;
    this.host = host;
  }

  startPlayback(environmentId: EnvironmentId): void {
    const gen = ++this.generation;
    this.resetState();
    this.deps.stopManualReadAloud?.();
    this.playback =
      this.deps.createSpokenPlayback?.({
        environmentId,
        onStateChange: (snap) => {
          if (gen !== this.generation) return;
          this.status = snap.status;
          this.usesSystemVoice = snap.usesSystemVoice;
          this.updateMicGate();
          this.host.onStateChange();
        },
        onError: (msg) => gen === this.generation && this.host.onError(msg),
      }) ?? null;
  }

  connectBridge(target: Target): void {
    const activePlayback = this.playback;
    if (!activePlayback || !this.deps.connectSpokenCall) return;
    const gen = this.generation;
    const bridge = this.deps.connectSpokenCall({
      target,
      onPlay: (event) => {
        if (gen !== this.generation) return;
        if (this.host.isUserBusy()) {
          bridge.reportPlayback({
            utteranceId: event.utteranceId,
            outcome: "interrupted",
            spokenSentenceCount: 0,
            interruptReason: "barge_in",
          });
          return;
        }
        this.deps.stopManualReadAloud?.();
        if (this.activeUtterance !== null) this.interruptActive("superseded");
        const utterance = { id: event.utteranceId, reported: false };
        this.activeUtterance = utterance;
        void activePlayback.playUtterance(event.sentences).then((report) => {
          if (this.activeUtterance === utterance) this.activeUtterance = null;
          if (!utterance.reported && this.bridge === bridge) {
            utterance.reported = true;
            bridge.reportPlayback({ utteranceId: event.utteranceId, ...report });
          }
        });
      },
      onCancel: (event) => {
        if (gen === this.generation && this.activeUtterance?.id === event.utteranceId)
          this.stop("superseded");
      },
    });
    this.bridge = bridge;
    bridge.setUserSpeaking(this.host.isUserBusy());
  }

  setUserSpeaking(busy: boolean): void {
    this.bridge?.setUserSpeaking(busy);
  }

  tryBargeIn(continuousVoicedMs: number): boolean {
    return (
      this.status !== "idle" &&
      !this.micGated &&
      continuousVoicedMs >= LIVE_VOICE_BARGE_IN_MIN_SPEECH_MS &&
      this.stop("barge_in")
    );
  }

  stop(reason: SpokenCallInterruptReason = "manual_stop"): boolean {
    if (this.status === "idle" && !this.micGated && this.activeUtterance === null) return false;
    this.interruptActive(reason);
    this.status = "idle";
    this.usesSystemVoice = false;
    this.clearGateTimer();
    if (this.micGated) {
      this.micGated = false;
      this.host.onMicGateChange(false);
    }
    this.host.onStateChange();
    return true;
  }

  notifySettingsChanged(): void {
    this.playback?.notifySettingsChanged();
    this.updateMicGate();
  }

  updateMicGate(): void {
    const shouldGate =
      this.status === "speaking" &&
      ((this.usesSystemVoice && this.deps.systemVoiceEchoCancelled !== true) ||
        this.deps.readPauseMicWhileSpeaking?.() === true) &&
      !this.host.isUserMidUtterance();
    if (shouldGate) {
      this.clearGateTimer();
      if (!this.micGated) {
        this.micGated = true;
        this.host.onMicGateChange(true);
      }
      return;
    }
    if (!this.micGated) return;
    const gen = this.generation;
    this.clearGateTimer();
    // oxlint-disable-next-line effecttsgo/global-timers -- the controller runs outside Effect
    this.micGateTimer = setTimeout(() => {
      this.micGateTimer = null;
      if (gen !== this.generation || !this.micGated) return;
      this.micGated = false;
      this.host.onMicGateChange(false);
    }, PLAYBACK_MIC_GATE_TAIL_MS);
  }

  dispose(): void {
    const hadStatus = this.status !== "idle";
    this.generation += 1;
    this.interruptActive("hang_up");
    this.playback?.dispose();
    this.playback = null;
    this.bridge?.dispose();
    this.bridge = null;
    this.resetState();
    if (hadStatus) this.host.onStateChange();
  }

  private interruptActive(reason: SpokenCallInterruptReason): void {
    const pending = this.activeUtterance;
    this.activeUtterance = null;
    const spokenSentenceCount = this.playback?.interrupt(reason);
    if (pending !== null && !pending.reported && spokenSentenceCount !== undefined) {
      pending.reported = true;
      this.bridge?.reportPlayback({
        utteranceId: pending.id,
        outcome: "interrupted",
        spokenSentenceCount,
        interruptReason: reason,
      });
    }
  }

  private resetState(): void {
    this.clearGateTimer();
    this.status = "idle";
    this.usesSystemVoice = false;
    this.micGated = false;
  }

  private clearGateTimer(): void {
    if (this.micGateTimer === null) return;
    clearTimeout(this.micGateTimer);
    this.micGateTimer = null;
  }
}
