import {
  VOICE_TURN_ENDPOINT_SAMPLE_RATE,
  VOICE_TURN_ENDPOINT_WINDOW_SECONDS,
} from "@t3tools/contracts";

export type LiveVoiceSegmenterPhase = "listening" | "speaking" | "checking_pause" | "muted";

export type LiveVoiceSendReason =
  | "turn_complete"
  | "silence_fallback"
  | "max_duration"
  | "mute"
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
}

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
};

export interface LiveVoiceSegmenterSnapshot {
  readonly phase: LiveVoiceSegmenterPhase;
  readonly hasBufferedSpeech: boolean;
  readonly utteranceDurationMs: number;
  readonly voicedDurationMs: number;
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
      readonly pcm: Float32Array;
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

export class LiveVoiceStateMachine {
  readonly config: LiveVoiceSegmenterConfig;
  private readonly preRollMaxSamples: number;
  private readonly minSpeechSamples: number;
  private readonly pauseCheckDelaySamples: number;
  private readonly maxSilenceFallbackSamples: number;
  private readonly maxUtteranceSamples: number;
  private readonly maxTrailingSilenceSamples: number;
  private readonly smartTurnWindowSamples: number;

  private phase: LiveVoiceSegmenterPhase = "listening";
  private pendingMute = false;
  private preRollChunks: Float32Array[] = [];
  private preRollSamples = 0;
  private utteranceChunks: Float32Array[] = [];
  private totalUtteranceSamples = 0;
  private voicedSamples = 0;
  private trailingSilenceSamples = 0;
  private inVoicedRun = false;
  private checkedCurrentPause = false;
  private pendingCheckId: number | null = null;
  private nextCheckId = 1;

  constructor(overrides?: Partial<LiveVoiceSegmenterConfig>) {
    this.config = {
      ...DEFAULT_LIVE_VOICE_SEGMENTER_CONFIG,
      ...overrides,
    };
    const sr = this.config.sampleRate;
    this.preRollMaxSamples = msToSamples(this.config.preRollMs, sr);
    this.minSpeechSamples = msToSamples(this.config.minSpeechMs, sr);
    this.pauseCheckDelaySamples = msToSamples(this.config.pauseCheckDelayMs, sr);
    this.maxSilenceFallbackSamples = msToSamples(this.config.maxSilenceFallbackMs, sr);
    this.maxUtteranceSamples = msToSamples(this.config.maxUtteranceMs, sr);
    this.maxTrailingSilenceSamples = msToSamples(this.config.maxTrailingSilenceMs, sr);
    this.smartTurnWindowSamples = Math.max(1, Math.round(this.config.smartTurnWindowSeconds * sr));
  }

  getSnapshot(): LiveVoiceSegmenterSnapshot {
    return {
      phase: this.pendingMute ? "muted" : this.phase,
      hasBufferedSpeech:
        !this.pendingMute &&
        (this.phase === "speaking" || this.phase === "checking_pause") &&
        this.voicedSamples >= this.minSpeechSamples,
      utteranceDurationMs: samplesToMs(this.totalUtteranceSamples, this.config.sampleRate),
      voicedDurationMs: samplesToMs(this.voicedSamples, this.config.sampleRate),
      trailingSilenceMs: samplesToMs(this.trailingSilenceSamples, this.config.sampleRate),
      pendingCheckId: this.pendingCheckId,
    };
  }

  isPendingMute(): boolean {
    return this.pendingMute;
  }

  reset(): void {
    this.pendingMute = false;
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
      this.voicedSamples = frame.length;
      this.trailingSilenceSamples = 0;
      this.inVoicedRun = true;
      this.checkedCurrentPause = false;
      this.pendingCheckId = null;
      this.clearPreRoll();
      this.phase = "speaking";

      if (this.totalUtteranceSamples >= this.maxUtteranceSamples) {
        return this.finalizeMaxDuration();
      }
      return [];
    }

    this.utteranceChunks.push(frame);
    this.totalUtteranceSamples += frame.length;

    const isVoiced = this.inVoicedRun
      ? probability >= this.config.speechEndThreshold
      : probability >= this.config.speechStartThreshold;

    if (isVoiced) {
      this.inVoicedRun = true;
      this.voicedSamples += frame.length;
      this.trailingSilenceSamples = 0;
      this.checkedCurrentPause = false;
      if (this.phase === "checking_pause") {
        this.pendingCheckId = null;
        this.phase = "speaking";
      }
    } else {
      this.inVoicedRun = false;
      this.trailingSilenceSamples += frame.length;
    }

    if (this.totalUtteranceSamples >= this.maxUtteranceSamples) {
      return this.finalizeMaxDuration();
    }

    if (this.pendingMute) {
      return [];
    }

    if (this.trailingSilenceSamples >= this.maxSilenceFallbackSamples) {
      return this.finalizeOrDiscard("silence_fallback");
    }

    if (this.trailingSilenceSamples >= this.pauseCheckDelaySamples && !this.checkedCurrentPause) {
      if (this.voicedSamples < this.minSpeechSamples) {
        this.preserveSilencePreRoll();
        this.clearUtterance();
        this.phase = "listening";
        return [];
      }

      const checkId = this.nextCheckId++;
      this.pendingCheckId = checkId;
      this.checkedCurrentPause = true;
      this.phase = "checking_pause";
      return [
        {
          type: "check_turn_endpoint",
          checkId,
          trailingPcm: sliceTail(
            this.utteranceChunks,
            this.totalUtteranceSamples,
            this.smartTurnWindowSamples,
          ),
          utteranceDurationMs: samplesToMs(this.totalUtteranceSamples, this.config.sampleRate),
        },
      ];
    }

    return [];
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
    if (this.phase === "muted" || this.pendingMute) {
      return;
    }
    this.pendingMute = true;
    this.pendingCheckId = null;
  }

  finishMute(): ReadonlyArray<LiveVoiceSegmenterAction> {
    if (!this.pendingMute) {
      return [];
    }
    this.pendingMute = false;
    const actions = this.finalizeOrDiscard("mute");
    this.clearPreRoll();
    this.phase = "muted";
    return actions;
  }

  setMuted(muted: boolean): ReadonlyArray<LiveVoiceSegmenterAction> {
    if (muted) {
      this.pendingMute = false;
      if (this.phase === "muted") {
        return [];
      }
      const actions = this.finalizeOrDiscard("mute");
      this.clearPreRoll();
      this.phase = "muted";
      return actions;
    }

    if (this.pendingMute) {
      this.pendingMute = false;
      const actions = this.finalizeOrDiscard("mute");
      this.clearPreRoll();
      this.phase = "listening";
      return actions;
    }

    if (this.phase === "muted") {
      this.clearUtterance();
      this.clearPreRoll();
      this.phase = "listening";
    }
    return [];
  }

  hangUp(): ReadonlyArray<LiveVoiceSegmenterAction> {
    this.pendingMute = false;
    const actions = this.finalizeOrDiscard("hangup");
    this.clearPreRoll();
    this.phase = "listening";
    return actions;
  }

  cancelToDraft(): ReadonlyArray<LiveVoiceSegmenterAction> {
    if (this.pendingMute || (this.phase !== "speaking" && this.phase !== "checking_pause")) {
      return [];
    }
    if (this.voicedSamples < this.minSpeechSamples) {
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
    const overflowSamples = Math.max(0, this.totalUtteranceSamples - this.maxUtteranceSamples);
    const overflowPcm =
      overflowSamples > 0
        ? sliceTail(this.utteranceChunks, this.totalUtteranceSamples, overflowSamples)
        : null;
    const stillVoiced = this.inVoicedRun;
    const actions = this.finalizeOrDiscard("max_duration");
    if (overflowPcm !== null && stillVoiced) {
      this.utteranceChunks = [overflowPcm];
      this.totalUtteranceSamples = overflowPcm.length;
      this.voicedSamples = overflowPcm.length;
      this.trailingSilenceSamples = 0;
      this.inVoicedRun = true;
      this.phase = "speaking";
    } else if (stillVoiced) {
      this.inVoicedRun = true;
    }
    return actions;
  }

  private finalizeOrDiscard(reason: LiveVoiceSendReason): ReadonlyArray<LiveVoiceSegmenterAction> {
    const shouldSend =
      (this.phase === "speaking" || this.phase === "checking_pause") &&
      this.voicedSamples >= this.minSpeechSamples;
    const preserveTail = reason === "turn_complete" || reason === "silence_fallback";
    if (!shouldSend) {
      if (preserveTail) {
        this.preserveSilencePreRoll();
      }
      this.clearUtterance();
      this.phase = "listening";
      return [];
    }

    const { pcm, durationMs } = this.extractTrimmedUtterance();
    if (preserveTail) {
      this.preserveSilencePreRoll();
    }
    this.clearUtterance();
    this.phase = "listening";
    return [{ type: "send", reason, pcm, durationMs }];
  }

  private extractTrimmedUtterance(): { readonly pcm: Float32Array; readonly durationMs: number } {
    const excessSilence = Math.max(0, this.trailingSilenceSamples - this.maxTrailingSilenceSamples);
    const keepSamples = Math.min(
      this.maxUtteranceSamples,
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
    if (this.preRollMaxSamples <= 0) {
      return;
    }
    this.preRollChunks.push(frame);
    this.preRollSamples += frame.length;
    while (this.preRollSamples > this.preRollMaxSamples && this.preRollChunks.length > 0) {
      const oldest = this.preRollChunks[0]!;
      const overflow = this.preRollSamples - this.preRollMaxSamples;
      if (oldest.length <= overflow) {
        this.preRollChunks.shift();
        this.preRollSamples -= oldest.length;
      } else {
        this.preRollChunks[0] = oldest.subarray(overflow);
        this.preRollSamples -= overflow;
      }
    }
  }

  private clearPreRoll(): void {
    this.preRollChunks = [];
    this.preRollSamples = 0;
  }

  private clearUtterance(): void {
    this.utteranceChunks = [];
    this.totalUtteranceSamples = 0;
    this.voicedSamples = 0;
    this.trailingSilenceSamples = 0;
    this.inVoicedRun = false;
    this.checkedCurrentPause = false;
    this.pendingCheckId = null;
  }
}
