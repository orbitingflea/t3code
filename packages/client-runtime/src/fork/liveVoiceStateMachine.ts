import {
  type LiveVoiceChunkRole,
  VOICE_TURN_ENDPOINT_SAMPLE_RATE,
  VOICE_TURN_ENDPOINT_WINDOW_SECONDS,
} from "@t3tools/contracts/fork/voiceTurnEndpoint";

export type LiveVoiceSegmenterPhase = "listening" | "speaking" | "checking_pause" | "muted";

export type LiveVoiceSendReason =
  | "early_chunk"
  | "turn_complete"
  | "silence_fallback"
  | "max_duration"
  | "mute"
  | "thread_switch"
  | "hangup";

export interface LiveVoiceSegmenterConfig {
  readonly sampleRate: number;
  readonly speechStartThreshold: number;
  readonly speechEndThreshold: number;
  readonly preRollMs: number;
  readonly minSpeechMs: number;
  readonly pauseCheckDelayMs: number;
  readonly maxSilenceFallbackMs: number;
  readonly maxUtteranceMs: number;
  readonly maxTrailingSilenceMs: number;
  readonly smartTurnWindowSeconds: number;
  readonly earlyChunkEnabled: boolean;
  readonly earlyChunkFirstMinUtteranceMs: number;
  readonly earlyChunkNextMinUtteranceMs: number;
  readonly earlyChunkMinSpeechMs: number;
  readonly earlyChunkMinPauseMs: number;
  readonly utteranceIdPrefix: string;
}

const EARLY_CHUNK_TAIL_MIN_SPEECH_MS = 96;
/** Sustained voiced speech required to barge in over assistant playback without coughing false triggers. */
export const LIVE_VOICE_BARGE_IN_MIN_SPEECH_MS = 320;
const BARGE_IN_SILENCE_RESET_MS = 128;

const DEFAULT_LIVE_VOICE_SEGMENTER_CONFIG: LiveVoiceSegmenterConfig = {
  sampleRate: VOICE_TURN_ENDPOINT_SAMPLE_RATE,
  speechStartThreshold: 0.5,
  speechEndThreshold: 0.35,
  preRollMs: 320,
  minSpeechMs: 500,
  pauseCheckDelayMs: 600,
  maxSilenceFallbackMs: 10_000,
  maxUtteranceMs: 300_000,
  maxTrailingSilenceMs: 320,
  smartTurnWindowSeconds: VOICE_TURN_ENDPOINT_WINDOW_SECONDS,
  earlyChunkEnabled: true,
  earlyChunkFirstMinUtteranceMs: 12_000,
  earlyChunkNextMinUtteranceMs: 15_000,
  earlyChunkMinSpeechMs: 5_000,
  earlyChunkMinPauseMs: 250,
  utteranceIdPrefix: "",
};

export interface LiveVoiceSegmenterSnapshot {
  /** What the user last asked for; `phase` follows once the audio already recorded is handled. */
  readonly muted: boolean;
  readonly phase: LiveVoiceSegmenterPhase;
  readonly hasBufferedSpeech: boolean;
  readonly hasDispatchedEarlyChunk: boolean;
  readonly activeUtteranceId: string | null;
  readonly utteranceDurationMs: number;
  readonly voicedDurationMs: number;
  readonly continuousVoicedMs: number;
  readonly trailingSilenceMs: number;
  readonly pendingCheckId: number | null;
}

export type LiveVoiceSegmenterAction =
  | {
      readonly type: "check_turn_endpoint";
      readonly checkId: number;
      readonly trailingPcm: Float32Array;
      readonly utteranceDurationMs: number;
    }
  | {
      readonly type: "send";
      readonly reason: LiveVoiceSendReason;
      readonly chunkRole?: LiveVoiceChunkRole | undefined;
      readonly utteranceId?: string | undefined;
      readonly pcm: Float32Array | null;
      readonly durationMs: number;
    }
  | {
      readonly type: "draft";
      readonly pcm: Float32Array;
      readonly durationMs: number;
    };

function msToSamples(ms: number, sampleRate: number): number {
  return Math.max(0, Math.round((ms / 1000) * sampleRate));
}

function samplesToMs(samples: number, sampleRate: number): number {
  if (sampleRate <= 0 || samples <= 0) {
    return 0;
  }
  return Math.round((samples / sampleRate) * 1000);
}

function flattenPrefix(chunks: ReadonlyArray<Float32Array>, sampleCount: number): Float32Array {
  const out = new Float32Array(sampleCount);
  let offset = 0;
  for (const chunk of chunks) {
    if (offset >= sampleCount) {
      break;
    }
    const take = Math.min(chunk.length, sampleCount - offset);
    out.set(take === chunk.length ? chunk : chunk.subarray(0, take), offset);
    offset += take;
  }
  return out;
}

function sliceTail(
  chunks: ReadonlyArray<Float32Array>,
  totalSamples: number,
  maxSamples: number,
): Float32Array {
  const takeTotal = Math.min(totalSamples, maxSamples);
  const out = new Float32Array(takeTotal);
  let remaining = takeTotal;
  for (let i = chunks.length - 1; i >= 0 && remaining > 0; i -= 1) {
    const chunk = chunks[i]!;
    const take = Math.min(chunk.length, remaining);
    const sourceStart = chunk.length - take;
    const targetStart = remaining - take;
    out.set(chunk.subarray(sourceStart), targetStart);
    remaining -= take;
  }
  return out;
}

function appendRollingFrame(
  chunks: Float32Array[],
  totalSamples: number,
  frame: Float32Array,
  maxSamples: number,
): number {
  if (maxSamples <= 0) {
    return 0;
  }
  chunks.push(frame);
  let nextTotal = totalSamples + frame.length;
  while (nextTotal > maxSamples && chunks.length > 0) {
    const oldest = chunks[0]!;
    const overflow = nextTotal - maxSamples;
    if (oldest.length <= overflow) {
      chunks.shift();
      nextTotal -= oldest.length;
    } else {
      chunks[0] = oldest.subarray(overflow);
      nextTotal -= overflow;
    }
  }
  return nextTotal;
}

export class LiveVoiceStateMachine {
  readonly config: LiveVoiceSegmenterConfig;
  private readonly preRollMaxSamples: number;
  private readonly minSpeechSamples: number;
  private readonly earlyChunkTailMinSpeechSamples: number;
  private readonly pauseCheckDelaySamples: number;
  private readonly maxSilenceFallbackSamples: number;
  private readonly maxUtteranceSamples: number;
  private readonly maxTrailingSilenceSamples: number;
  private readonly smartTurnWindowSamples: number;
  private readonly earlyChunkFirstMinUtteranceSamples: number;
  private readonly earlyChunkNextMinUtteranceSamples: number;
  private readonly earlyChunkMinSpeechSamples: number;
  private readonly earlyChunkMinPauseSamples: number;
  private readonly bargeInSilenceResetSamples: number;

  private earlyChunkEnabled: boolean;
  private phase: LiveVoiceSegmenterPhase = "listening";
  private pendingMute: null | "mute" | "unmute" = null;
  private preRollChunks: Float32Array[] = [];
  private preRollSamples = 0;
  private utteranceChunks: Float32Array[] = [];
  private totalUtteranceSamples = 0;
  private emittedUtteranceSamples = 0;
  private smartTurnChunks: Float32Array[] = [];
  private smartTurnSamples = 0;
  private voicedSamples = 0;
  private utteranceMinSpeechSamples: number;
  private continuousVoicedSamples = 0;
  private trailingSilenceSamples = 0;
  private inVoicedRun = false;
  private checkedCurrentPause = false;
  private activeUtteranceId: string | null = null;
  private nextUtteranceSeq = 1;
  private pendingCheckId: number | null = null;
  private nextCheckId = 1;

  constructor(overrides?: Partial<LiveVoiceSegmenterConfig>) {
    this.config = {
      ...DEFAULT_LIVE_VOICE_SEGMENTER_CONFIG,
      ...overrides,
    };
    this.earlyChunkEnabled = this.config.earlyChunkEnabled;
    const sr = this.config.sampleRate;
    this.preRollMaxSamples = msToSamples(this.config.preRollMs, sr);
    this.minSpeechSamples = msToSamples(this.config.minSpeechMs, sr);
    this.utteranceMinSpeechSamples = this.minSpeechSamples;
    this.earlyChunkTailMinSpeechSamples = Math.min(
      this.minSpeechSamples,
      msToSamples(EARLY_CHUNK_TAIL_MIN_SPEECH_MS, sr),
    );
    this.pauseCheckDelaySamples = msToSamples(this.config.pauseCheckDelayMs, sr);
    this.maxSilenceFallbackSamples = msToSamples(this.config.maxSilenceFallbackMs, sr);
    this.maxUtteranceSamples = msToSamples(this.config.maxUtteranceMs, sr);
    this.maxTrailingSilenceSamples = msToSamples(this.config.maxTrailingSilenceMs, sr);
    this.smartTurnWindowSamples = Math.max(1, Math.round(this.config.smartTurnWindowSeconds * sr));
    this.earlyChunkFirstMinUtteranceSamples = msToSamples(
      this.config.earlyChunkFirstMinUtteranceMs,
      sr,
    );
    this.earlyChunkNextMinUtteranceSamples = msToSamples(
      this.config.earlyChunkNextMinUtteranceMs,
      sr,
    );
    this.earlyChunkMinSpeechSamples = msToSamples(this.config.earlyChunkMinSpeechMs, sr);
    this.earlyChunkMinPauseSamples = msToSamples(this.config.earlyChunkMinPauseMs, sr);
    this.bargeInSilenceResetSamples = msToSamples(BARGE_IN_SILENCE_RESET_MS, sr);
  }

  getSnapshot(): LiveVoiceSegmenterSnapshot {
    return {
      muted: this.pendingMute === null ? this.phase === "muted" : this.pendingMute === "mute",
      phase: this.phase,
      hasBufferedSpeech:
        (this.phase === "speaking" || this.phase === "checking_pause") &&
        this.voicedSamples >= this.utteranceMinSpeechSamples,
      hasDispatchedEarlyChunk: this.activeUtteranceId !== null,
      activeUtteranceId: this.activeUtteranceId,
      utteranceDurationMs: samplesToMs(this.elapsedUtteranceSamples(), this.config.sampleRate),
      voicedDurationMs: samplesToMs(this.voicedSamples, this.config.sampleRate),
      continuousVoicedMs: samplesToMs(this.continuousVoicedSamples, this.config.sampleRate),
      trailingSilenceMs: samplesToMs(this.trailingSilenceSamples, this.config.sampleRate),
      pendingCheckId: this.pendingCheckId,
    };
  }

  isPendingMute(): boolean {
    return this.pendingMute !== null;
  }

  reset(): void {
    this.pendingMute = null;
    this.clearUtterance();
    this.clearPreRoll();
    this.phase = "listening";
  }

  pushFrame(
    samples: Float32Array,
    speechProbability: number,
  ): ReadonlyArray<LiveVoiceSegmenterAction> {
    if (samples.length === 0 || this.phase === "muted") {
      return [];
    }

    const probability = Number.isFinite(speechProbability) ? speechProbability : 0;
    const frame = samples.slice();

    if (this.phase === "listening") {
      const threshold = this.inVoicedRun
        ? this.config.speechEndThreshold
        : this.config.speechStartThreshold;
      if (probability < threshold) {
        this.inVoicedRun = false;
        this.appendPreRoll(frame);
        return [];
      }

      this.utteranceChunks = [...this.preRollChunks, frame];
      this.totalUtteranceSamples = this.preRollSamples + frame.length;
      this.resetSmartTurnTail(this.utteranceChunks);
      this.voicedSamples = frame.length;
      this.continuousVoicedSamples = frame.length;
      this.trailingSilenceSamples = 0;
      this.inVoicedRun = true;
      this.checkedCurrentPause = false;
      this.activeUtteranceId = null;
      this.pendingCheckId = null;
      this.clearPreRoll();
      this.phase = "speaking";

      if (this.totalUtteranceSamples >= this.maxUtteranceSamples) {
        return this.finalizeMaxDuration();
      }
      return [];
    }

    const isVoiced = this.inVoicedRun
      ? probability >= this.config.speechEndThreshold
      : probability >= this.config.speechStartThreshold;

    const actions: LiveVoiceSegmenterAction[] = [];
    if (this.shouldEmitEarlyChunk(isVoiced)) {
      actions.push(this.emitEarlyChunk());
    }

    this.utteranceChunks.push(frame);
    this.totalUtteranceSamples += frame.length;
    this.appendSmartTurnTail(frame);

    if (isVoiced) {
      this.inVoicedRun = true;
      this.voicedSamples += frame.length;
      this.continuousVoicedSamples += frame.length;
      this.trailingSilenceSamples = 0;
      this.checkedCurrentPause = false;
      if (this.phase === "checking_pause") {
        this.pendingCheckId = null;
        this.phase = "speaking";
      }
    } else {
      this.inVoicedRun = false;
      this.trailingSilenceSamples += frame.length;
      if (this.trailingSilenceSamples >= this.bargeInSilenceResetSamples) {
        this.continuousVoicedSamples = 0;
      }
    }

    if (this.elapsedUtteranceSamples() >= this.maxUtteranceSamples) {
      actions.push(...this.finalizeMaxDuration());
      return actions;
    }

    if (this.pendingMute !== null) {
      return actions;
    }

    if (this.trailingSilenceSamples >= this.maxSilenceFallbackSamples) {
      actions.push(...this.finalizeOrDiscard("silence_fallback"));
      return actions;
    }

    if (this.trailingSilenceSamples >= this.pauseCheckDelaySamples && !this.checkedCurrentPause) {
      if (this.activeUtteranceId === null && this.voicedSamples < this.utteranceMinSpeechSamples) {
        this.preserveSilencePreRoll();
        this.clearUtterance();
        this.phase = "listening";
        return actions;
      }

      const checkId = this.nextCheckId++;
      this.pendingCheckId = checkId;
      this.checkedCurrentPause = true;
      this.phase = "checking_pause";
      actions.push({
        type: "check_turn_endpoint",
        checkId,
        trailingPcm: sliceTail(
          this.smartTurnChunks,
          this.smartTurnSamples,
          this.smartTurnWindowSamples,
        ),
        utteranceDurationMs: samplesToMs(this.elapsedUtteranceSamples(), this.config.sampleRate),
      });
      return actions;
    }

    return actions;
  }

  resolvePauseCheck(
    checkId: number,
    outcome: { readonly kind: "result"; readonly complete: boolean } | { readonly kind: "error" },
  ): ReadonlyArray<LiveVoiceSegmenterAction> {
    if (this.phase !== "checking_pause" || this.pendingCheckId !== checkId) {
      return [];
    }

    this.pendingCheckId = null;
    if (outcome.kind === "result" && outcome.complete) {
      return this.finalizeOrDiscard("turn_complete");
    }

    this.phase = "speaking";
    return [];
  }

  beginMute(): void {
    if (this.pendingMute !== null) {
      this.pendingMute = "mute";
      return;
    }
    if (this.phase === "muted") {
      return;
    }
    this.pendingMute = "mute";
    this.pendingCheckId = null;
  }

  finishMute(): ReadonlyArray<LiveVoiceSegmenterAction> {
    if (this.pendingMute === null) {
      return [];
    }
    const nextPhase: LiveVoiceSegmenterPhase = this.pendingMute === "mute" ? "muted" : "listening";
    this.pendingMute = null;
    const actions = this.finalizeOrDiscard("mute");
    this.clearPreRoll();
    this.phase = nextPhase;
    return actions;
  }

  setMuted(muted: boolean): ReadonlyArray<LiveVoiceSegmenterAction> {
    if (muted) {
      this.pendingMute = null;
      if (this.phase === "muted") {
        return [];
      }
      const actions = this.finalizeOrDiscard("mute");
      this.clearPreRoll();
      this.phase = "muted";
      return actions;
    }

    if (this.pendingMute !== null) {
      this.pendingMute = "unmute";
      return [];
    }

    if (this.phase === "muted") {
      this.clearUtterance();
      this.clearPreRoll();
      this.phase = "listening";
    }
    return [];
  }

  setEarlyChunkEnabled(enabled: boolean): void {
    this.earlyChunkEnabled = enabled;
  }

  /** Keeps the current utterance however short it is, because it already interrupted a reply. */
  keepUtterance(): void {
    this.utteranceMinSpeechSamples = 0;
  }

  /** Ends the current utterance without changing whether the microphone is muted. */
  finishUtterance(): ReadonlyArray<LiveVoiceSegmenterAction> {
    if (this.phase === "muted") return [];
    const actions = this.finalizeOrDiscard("thread_switch");
    this.clearPreRoll();
    return actions;
  }

  hangUp(): ReadonlyArray<LiveVoiceSegmenterAction> {
    this.pendingMute = null;
    const actions = this.finalizeOrDiscard("hangup");
    this.clearPreRoll();
    this.phase = "listening";
    return actions;
  }

  cancelToDraft(): ReadonlyArray<LiveVoiceSegmenterAction> {
    if (this.phase !== "speaking" && this.phase !== "checking_pause") {
      return [];
    }
    if (this.voicedSamples < this.utteranceMinSpeechSamples) {
      this.clearUtterance();
      this.phase = "listening";
      return [];
    }

    const { pcm, durationMs } = this.extractTrimmedUtterance();
    this.clearUtterance();
    this.phase = "listening";
    return [{ type: "draft", pcm, durationMs }];
  }

  private finalizeMaxDuration(): ReadonlyArray<LiveVoiceSegmenterAction> {
    const overflowSamples = Math.max(0, this.elapsedUtteranceSamples() - this.maxUtteranceSamples);
    const overflowPcm =
      overflowSamples > 0
        ? sliceTail(this.utteranceChunks, this.totalUtteranceSamples, overflowSamples)
        : null;
    const stillVoiced = this.inVoicedRun;
    const actions = this.finalizeOrDiscard("max_duration");
    if (overflowPcm !== null && stillVoiced) {
      this.utteranceChunks = [overflowPcm];
      this.totalUtteranceSamples = overflowPcm.length;
      this.resetSmartTurnTail(this.utteranceChunks);
      this.voicedSamples = overflowPcm.length;
      this.trailingSilenceSamples = 0;
      this.inVoicedRun = true;
      this.phase = "speaking";
    } else if (stillVoiced) {
      this.inVoicedRun = true;
    }
    return actions;
  }

  private shouldEmitEarlyChunk(isVoiced: boolean): boolean {
    if (!this.earlyChunkEnabled || this.pendingMute !== null || !isVoiced) {
      return false;
    }
    if (this.trailingSilenceSamples < this.earlyChunkMinPauseSamples) {
      return false;
    }
    if (this.voicedSamples < this.earlyChunkMinSpeechSamples) {
      return false;
    }
    const minUtteranceSamples =
      this.activeUtteranceId !== null
        ? this.earlyChunkNextMinUtteranceSamples
        : this.earlyChunkFirstMinUtteranceSamples;
    return this.totalUtteranceSamples >= minUtteranceSamples;
  }

  private emitEarlyChunk(): LiveVoiceSegmenterAction {
    const { pcm, durationMs } = this.extractTrimmedUtterance();
    const leadingSilenceSamples = Math.min(this.trailingSilenceSamples, this.preRollMaxSamples);
    const leadingSilence =
      leadingSilenceSamples > 0
        ? sliceTail(this.utteranceChunks, this.totalUtteranceSamples, leadingSilenceSamples)
        : null;
    const utteranceId =
      this.activeUtteranceId ??
      (this.config.utteranceIdPrefix.length > 0
        ? `${this.config.utteranceIdPrefix}-${this.nextUtteranceSeq++}`
        : `u${this.nextUtteranceSeq++}`);

    this.emittedUtteranceSamples += this.totalUtteranceSamples - leadingSilenceSamples;
    this.utteranceChunks = leadingSilence !== null ? [leadingSilence] : [];
    this.totalUtteranceSamples = leadingSilence !== null ? leadingSilence.length : 0;
    this.voicedSamples = 0;
    this.trailingSilenceSamples = 0;
    this.checkedCurrentPause = false;
    this.pendingCheckId = null;
    this.phase = "speaking";
    this.activeUtteranceId = utteranceId;
    this.utteranceMinSpeechSamples = this.earlyChunkTailMinSpeechSamples;

    return {
      type: "send",
      reason: "early_chunk",
      chunkRole: "preliminary",
      utteranceId,
      pcm,
      durationMs,
    };
  }

  private finalizeOrDiscard(reason: LiveVoiceSendReason): ReadonlyArray<LiveVoiceSegmenterAction> {
    const utteranceId = this.activeUtteranceId;
    const isActive = this.phase === "speaking" || this.phase === "checking_pause";
    const hasSpokenTail = this.voicedSamples >= this.utteranceMinSpeechSamples;
    const preserveTail = reason === "turn_complete" || reason === "silence_fallback";
    if (!isActive || (utteranceId === null && !hasSpokenTail)) {
      if (preserveTail) {
        this.preserveSilencePreRoll();
      }
      this.clearUtterance();
      this.phase = "listening";
      return [];
    }

    if (utteranceId !== null && !hasSpokenTail) {
      if (preserveTail) {
        this.preserveSilencePreRoll();
      }
      this.clearUtterance();
      this.phase = "listening";
      return [
        {
          type: "send",
          reason,
          chunkRole: "final",
          utteranceId,
          pcm: null,
          durationMs: 0,
        },
      ];
    }

    const { pcm, durationMs } = this.extractTrimmedUtterance();
    if (preserveTail) {
      this.preserveSilencePreRoll();
    }
    this.clearUtterance();
    this.phase = "listening";
    return [
      {
        type: "send",
        reason,
        ...(utteranceId === null ? {} : { chunkRole: "final" as const, utteranceId }),
        pcm,
        durationMs,
      },
    ];
  }

  private extractTrimmedUtterance(): { readonly pcm: Float32Array; readonly durationMs: number } {
    const excessSilence = Math.max(0, this.trailingSilenceSamples - this.maxTrailingSilenceSamples);
    const keepSamples = Math.min(
      Math.max(0, this.maxUtteranceSamples - this.emittedUtteranceSamples),
      Math.max(0, this.totalUtteranceSamples - excessSilence),
    );
    const pcm = flattenPrefix(this.utteranceChunks, keepSamples);
    return {
      pcm,
      durationMs: samplesToMs(keepSamples, this.config.sampleRate),
    };
  }

  private preserveSilencePreRoll(): void {
    const tailSilenceSamples = Math.min(this.trailingSilenceSamples, this.preRollMaxSamples);
    if (tailSilenceSamples <= 0) {
      return;
    }
    const tail = sliceTail(this.utteranceChunks, this.totalUtteranceSamples, tailSilenceSamples);
    this.preRollChunks = [tail];
    this.preRollSamples = tail.length;
  }

  private appendPreRoll(frame: Float32Array): void {
    this.preRollSamples = appendRollingFrame(
      this.preRollChunks,
      this.preRollSamples,
      frame,
      this.preRollMaxSamples,
    );
  }

  private resetSmartTurnTail(chunks: ReadonlyArray<Float32Array>): void {
    this.smartTurnChunks = [];
    this.smartTurnSamples = 0;
    for (const chunk of chunks) {
      this.appendSmartTurnTail(chunk);
    }
  }

  private appendSmartTurnTail(frame: Float32Array): void {
    this.smartTurnSamples = appendRollingFrame(
      this.smartTurnChunks,
      this.smartTurnSamples,
      frame,
      this.smartTurnWindowSamples,
    );
  }

  private clearPreRoll(): void {
    this.preRollChunks = [];
    this.preRollSamples = 0;
  }

  private elapsedUtteranceSamples(): number {
    return this.emittedUtteranceSamples + this.totalUtteranceSamples;
  }

  private clearUtterance(): void {
    this.utteranceChunks = [];
    this.totalUtteranceSamples = 0;
    this.emittedUtteranceSamples = 0;
    this.smartTurnChunks = [];
    this.smartTurnSamples = 0;
    this.voicedSamples = 0;
    this.utteranceMinSpeechSamples = this.minSpeechSamples;
    this.continuousVoicedSamples = 0;
    this.trailingSilenceSamples = 0;
    this.inVoicedRun = false;
    this.checkedCurrentPause = false;
    this.activeUtteranceId = null;
    this.pendingCheckId = null;
  }
}
