import type { MirrorVerdictReason } from "@t3tools/contracts/fork/previewDomMirror";

const COMPLEXITY_THRESHOLDS = {
  videoMinWidth: 60,
  videoMinHeight: 40,
  videoAreaPx: 40_000,
  canvasMinWidth: 120,
  canvasMinHeight: 80,
  canvasViewportRatio: 0.14,
  iframeMinWidth: 200,
  iframeMinHeight: 150,
  iframeViewportRatio: 0.25,
  churnHighPerSec: 450,
  churnSpikePerSec: 1200,
  churnCleanPerSec: 150,
  churnHighConsecutive: 2,
  churnCleanConsecutive: 4,
  maxNodes: 30_000,
  maxSnapshotBytes: 8 * 1024 * 1024,
} as const;

export interface ComplexitySample {
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly videoCount: number;
  readonly videoArea: number;
  readonly canvasCount: number;
  readonly canvasArea: number;
  readonly iframeCount: number;
  readonly iframeArea: number;
  readonly mutPerSec: number;
  readonly nodeCount: number;
  readonly snapshotBytes?: number;
  readonly notHtml?: boolean;
  readonly richEditorFocused?: boolean;
  readonly interactionBusy?: boolean;
  readonly navigated?: boolean;
}

export interface ComplexityTrackerState {
  readonly churnActive: boolean;
  readonly highSamples: number;
  readonly cleanSamples: number;
}

export const INITIAL_COMPLEXITY_STATE: ComplexityTrackerState = {
  churnActive: false,
  highSamples: 0,
  cleanSamples: 0,
};

export interface ComplexityVerdict {
  readonly mode: "dom" | "stream";
  readonly reason?: MirrorVerdictReason;
  readonly nextState: ComplexityTrackerState;
}

export function evaluateComplexity(
  sample: ComplexitySample,
  state: ComplexityTrackerState = INITIAL_COMPLEXITY_STATE,
): ComplexityVerdict {
  let churnActive = sample.navigated ? false : state.churnActive;
  let highSamples = sample.navigated ? 0 : state.highSamples;
  let cleanSamples = sample.navigated ? 0 : state.cleanSamples;

  if (sample.mutPerSec > COMPLEXITY_THRESHOLDS.churnSpikePerSec) {
    churnActive = true;
    highSamples = COMPLEXITY_THRESHOLDS.churnHighConsecutive;
    cleanSamples = 0;
  } else if (sample.mutPerSec > COMPLEXITY_THRESHOLDS.churnHighPerSec) {
    highSamples += 1;
    cleanSamples = 0;
    if (highSamples >= COMPLEXITY_THRESHOLDS.churnHighConsecutive) {
      churnActive = true;
    }
  } else {
    highSamples = 0;
    if (churnActive) {
      if (sample.mutPerSec < COMPLEXITY_THRESHOLDS.churnCleanPerSec && !sample.interactionBusy) {
        cleanSamples += 1;
        if (cleanSamples >= COMPLEXITY_THRESHOLDS.churnCleanConsecutive) {
          churnActive = false;
          cleanSamples = 0;
        }
      } else {
        cleanSamples = 0;
      }
    }
  }

  const nextState: ComplexityTrackerState = {
    churnActive,
    highSamples,
    cleanSamples,
  };

  if (sample.notHtml) {
    return { mode: "stream", reason: "not-html", nextState };
  }
  if (
    sample.nodeCount > COMPLEXITY_THRESHOLDS.maxNodes ||
    (sample.snapshotBytes !== undefined &&
      sample.snapshotBytes > COMPLEXITY_THRESHOLDS.maxSnapshotBytes)
  ) {
    return { mode: "stream", reason: "too-large", nextState };
  }
  if (sample.richEditorFocused) {
    return { mode: "stream", reason: "rich-editor", nextState };
  }

  const vpArea = Math.max(1, sample.viewportWidth * sample.viewportHeight);
  if (sample.videoCount > 0 && sample.videoArea > COMPLEXITY_THRESHOLDS.videoAreaPx) {
    return { mode: "stream", reason: "video", nextState };
  }
  if (
    sample.canvasCount > 0 &&
    sample.canvasArea > vpArea * COMPLEXITY_THRESHOLDS.canvasViewportRatio
  ) {
    return { mode: "stream", reason: "canvas", nextState };
  }
  if (
    sample.iframeCount > 0 &&
    sample.iframeArea > vpArea * COMPLEXITY_THRESHOLDS.iframeViewportRatio
  ) {
    return { mode: "stream", reason: "frame", nextState };
  }
  if (churnActive) {
    return { mode: "stream", reason: "churn", nextState };
  }

  return { mode: "dom", nextState };
}
