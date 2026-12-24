import {
  VOICE_TURN_ENDPOINT_SAMPLE_RATE,
  VOICE_TURN_ENDPOINT_WINDOW_SECONDS,
} from "@t3tools/contracts/fork/voiceTurnEndpoint";

export const SMART_TURN_NUM_MELS = 80;
export const SMART_TURN_NUM_FRAMES = 800;
export const SMART_TURN_TARGET_SAMPLES =
  VOICE_TURN_ENDPOINT_SAMPLE_RATE * VOICE_TURN_ENDPOINT_WINDOW_SECONDS;

const N_FFT = 400;
const HOP_LENGTH = 160;
const HALF_FFT = N_FFT / 2;
const NUM_FREQ_BINS = HALF_FFT + 1;
const MEL_FLOOR = 1e-10;
const NORM_VARIANCE_EPS = 1e-7;
const FFT_N1 = 16;
const FFT_N2 = 25;
const MAX_K2 = Math.floor((NUM_FREQ_BINS - 1) / FFT_N1) + 1;
const BIT_REV_16 = [0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15] as const;

interface SparseMelFilter {
  readonly start: number;
  readonly weights: Float64Array;
}

function hertzToMelSlaney(freq: number): number {
  const minLogHertz = 1000;
  const minLogMel = 15;
  const logStep = 27 / Math.log(6.4);
  if (freq < minLogHertz) return (3 * freq) / 200;
  return minLogMel + Math.log(freq / minLogHertz) * logStep;
}

function melToHertzSlaney(mel: number): number {
  const minLogHertz = 1000;
  const minLogMel = 15;
  const logStep = Math.log(6.4) / 27;
  if (mel < minLogMel) return (200 * mel) / 3;
  return minLogHertz * Math.exp(logStep * (mel - minLogMel));
}

function buildHannWindow(): Float64Array {
  const window = new Float64Array(N_FFT);
  for (let i = 0; i < N_FFT; i += 1) {
    window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N_FFT);
  }
  return window;
}

function buildSparseMelFilterbank(): ReadonlyArray<SparseMelFilter> {
  const melMin = hertzToMelSlaney(0);
  const melMax = hertzToMelSlaney(VOICE_TURN_ENDPOINT_SAMPLE_RATE / 2);
  const edgeCount = SMART_TURN_NUM_MELS + 2;
  const filterFreqs = new Float64Array(edgeCount);
  for (let i = 0; i < edgeCount; i += 1) {
    const mel = melMin + ((melMax - melMin) * i) / (edgeCount - 1);
    filterFreqs[i] = melToHertzSlaney(mel);
  }

  const fftStep = VOICE_TURN_ENDPOINT_SAMPLE_RATE / 2 / (NUM_FREQ_BINS - 1);
  const filters: SparseMelFilter[] = [];
  for (let m = 0; m < SMART_TURN_NUM_MELS; m += 1) {
    const left = filterFreqs[m]!;
    const center = filterFreqs[m + 1]!;
    const right = filterFreqs[m + 2]!;
    const leftDiff = center - left;
    const rightDiff = right - center;
    const enorm = 2 / (right - left);

    let start = -1;
    let end = -1;
    const dense = new Float64Array(NUM_FREQ_BINS);
    for (let k = 0; k < NUM_FREQ_BINS; k += 1) {
      const freq = k * fftStep;
      const down = (freq - left) / leftDiff;
      const up = (right - freq) / rightDiff;
      const value = Math.max(0, Math.min(down, up)) * enorm;
      if (value > 0) {
        if (start === -1) start = k;
        end = k + 1;
        dense[k] = value;
      }
    }
    filters.push(
      start === -1
        ? { start: 0, weights: new Float64Array(0) }
        : { start, weights: dense.slice(start, end) },
    );
  }
  return filters;
}

const HANN_WINDOW = buildHannWindow();
const MEL_FILTERS = buildSparseMelFilterbank();

const W16_COS = new Float64Array(FFT_N1 / 2);
const W16_SIN = new Float64Array(FFT_N1 / 2);
for (let i = 0; i < FFT_N1 / 2; i += 1) {
  const angle = (-2 * Math.PI * i) / FFT_N1;
  W16_COS[i] = Math.cos(angle);
  W16_SIN[i] = Math.sin(angle);
}

const W400_COS = new Float64Array(FFT_N1 * FFT_N2);
const W400_SIN = new Float64Array(FFT_N1 * FFT_N2);
for (let k1 = 0; k1 < FFT_N1; k1 += 1) {
  for (let n2 = 0; n2 < FFT_N2; n2 += 1) {
    const angle = (-2 * Math.PI * k1 * n2) / N_FFT;
    const idx = k1 * FFT_N2 + n2;
    W400_COS[idx] = Math.cos(angle);
    W400_SIN[idx] = Math.sin(angle);
  }
}

const W25_COS = new Float64Array(MAX_K2 * FFT_N2);
const W25_SIN = new Float64Array(MAX_K2 * FFT_N2);
for (let k2 = 0; k2 < MAX_K2; k2 += 1) {
  for (let n2 = 0; n2 < FFT_N2; n2 += 1) {
    const angle = (-2 * Math.PI * k2 * n2) / FFT_N2;
    const idx = k2 * FFT_N2 + n2;
    W25_COS[idx] = Math.cos(angle);
    W25_SIN[idx] = Math.sin(angle);
  }
}

function fft16InPlace(re: Float64Array, im: Float64Array): void {
  for (let len = 2; len <= FFT_N1; len <<= 1) {
    const half = len >>> 1;
    const step = FFT_N1 / len;
    for (let start = 0; start < FFT_N1; start += len) {
      for (let j = 0; j < half; j += 1) {
        const twiddle = j * step;
        const wr = W16_COS[twiddle]!;
        const wi = W16_SIN[twiddle]!;
        const u = start + j;
        const v = u + half;
        const vr = re[v]!;
        const vi = im[v]!;
        const tr = vr * wr - vi * wi;
        const ti = vr * wi + vi * wr;
        re[v] = re[u]! - tr;
        im[v] = im[u]! - ti;
        re[u] = re[u]! + tr;
        im[u] = im[u]! + ti;
      }
    }
  }
}

export function truncateOrLeftPadAudio(audio: Float32Array): Float32Array {
  if (audio.length === SMART_TURN_TARGET_SAMPLES) {
    return audio.slice();
  }
  const output = new Float32Array(SMART_TURN_TARGET_SAMPLES);
  if (audio.length > SMART_TURN_TARGET_SAMPLES) {
    output.set(audio.subarray(audio.length - SMART_TURN_TARGET_SAMPLES));
  } else {
    output.set(audio, SMART_TURN_TARGET_SAMPLES - audio.length);
  }
  return output;
}

interface LogMelState {
  readonly padded: Float64Array;
  readonly re16: Float64Array;
  readonly im16: Float64Array;
  readonly twiddledRe: Float64Array;
  readonly twiddledIm: Float64Array;
  readonly power: Float64Array;
  readonly logSpec: Float64Array;
  maxLog: number;
}

const ASYNC_FRAME_CHUNK = 50;

function prepareLogMelState(audio: Float32Array): LogMelState {
  const normalized = truncateOrLeftPadAudio(audio);

  let sum = 0;
  for (let i = 0; i < SMART_TURN_TARGET_SAMPLES; i += 1) {
    sum += normalized[i]!;
  }
  const mean = sum / SMART_TURN_TARGET_SAMPLES;
  let varianceSum = 0;
  for (let i = 0; i < SMART_TURN_TARGET_SAMPLES; i += 1) {
    const diff = normalized[i]! - mean;
    varianceSum += diff * diff;
  }
  const invStd = 1 / Math.sqrt(varianceSum / SMART_TURN_TARGET_SAMPLES + NORM_VARIANCE_EPS);
  for (let i = 0; i < SMART_TURN_TARGET_SAMPLES; i += 1) {
    normalized[i] = (normalized[i]! - mean) * invStd;
  }

  const padded = new Float64Array(SMART_TURN_TARGET_SAMPLES + N_FFT);
  for (let i = 0; i < HALF_FFT; i += 1) {
    padded[i] = normalized[HALF_FFT - i]!;
  }
  for (let i = 0; i < SMART_TURN_TARGET_SAMPLES; i += 1) {
    padded[HALF_FFT + i] = normalized[i]!;
  }
  for (let i = 0; i < HALF_FFT; i += 1) {
    padded[HALF_FFT + SMART_TURN_TARGET_SAMPLES + i] =
      normalized[SMART_TURN_TARGET_SAMPLES - 2 - i]!;
  }

  return {
    padded,
    re16: new Float64Array(FFT_N1),
    im16: new Float64Array(FFT_N1),
    twiddledRe: new Float64Array(FFT_N1 * FFT_N2),
    twiddledIm: new Float64Array(FFT_N1 * FFT_N2),
    power: new Float64Array(NUM_FREQ_BINS),
    logSpec: new Float64Array(SMART_TURN_NUM_MELS * SMART_TURN_NUM_FRAMES),
    maxLog: -Infinity,
  };
}

function computeLogMelFrames(state: LogMelState, startFrame: number, endFrame: number): void {
  const { padded, re16, im16, twiddledRe, twiddledIm, power, logSpec } = state;
  let { maxLog } = state;

  for (let frame = startFrame; frame < endFrame; frame += 1) {
    const base = frame * HOP_LENGTH;

    for (let n2 = 0; n2 < FFT_N2; n2 += 1) {
      for (let i = 0; i < FFT_N1; i += 1) {
        const n1 = BIT_REV_16[i]!;
        const sampleIdx = n1 * FFT_N2 + n2;
        re16[i] = padded[base + sampleIdx]! * HANN_WINDOW[sampleIdx]!;
        im16[i] = 0;
      }
      fft16InPlace(re16, im16);
      for (let k1 = 0; k1 < FFT_N1; k1 += 1) {
        const idx = k1 * FFT_N2 + n2;
        const wr = W400_COS[idx]!;
        const wi = W400_SIN[idx]!;
        const r = re16[k1]!;
        const im = im16[k1]!;
        twiddledRe[idx] = r * wr - im * wi;
        twiddledIm[idx] = r * wi + im * wr;
      }
    }

    for (let k = 0; k < NUM_FREQ_BINS; k += 1) {
      const k1 = k & 15;
      const k2 = k >>> 4;
      const rowOffset = k1 * FFT_N2;
      const wOffset = k2 * FFT_N2;
      let re = 0;
      let im = 0;
      for (let n2 = 0; n2 < FFT_N2; n2 += 1) {
        const ar = twiddledRe[rowOffset + n2]!;
        const ai = twiddledIm[rowOffset + n2]!;
        const wr = W25_COS[wOffset + n2]!;
        const wi = W25_SIN[wOffset + n2]!;
        re += ar * wr - ai * wi;
        im += ar * wi + ai * wr;
      }
      power[k] = re * re + im * im;
    }

    for (let m = 0; m < SMART_TURN_NUM_MELS; m += 1) {
      const filter = MEL_FILTERS[m]!;
      let energy = 0;
      for (let i = 0; i < filter.weights.length; i += 1) {
        energy += filter.weights[i]! * power[filter.start + i]!;
      }
      const value = Math.log10(energy > MEL_FLOOR ? energy : MEL_FLOOR);
      if (value > maxLog) maxLog = value;
      logSpec[m * SMART_TURN_NUM_FRAMES + frame] = value;
    }
  }
  state.maxLog = maxLog;
}

function finalizeLogMelFeatures(state: LogMelState): Float32Array {
  const floor = state.maxLog - 8;
  const features = new Float32Array(SMART_TURN_NUM_MELS * SMART_TURN_NUM_FRAMES);
  for (let i = 0; i < features.length; i += 1) {
    const clamped = state.logSpec[i]! > floor ? state.logSpec[i]! : floor;
    features[i] = (clamped + 4) / 4;
  }
  return features;
}

export function computeWhisperLogMelFeatures(audio: Float32Array): Float32Array {
  const state = prepareLogMelState(audio);
  computeLogMelFrames(state, 0, SMART_TURN_NUM_FRAMES);
  return finalizeLogMelFeatures(state);
}

export async function computeWhisperLogMelFeaturesAsync(
  audio: Float32Array,
  signal?: AbortSignal,
): Promise<Float32Array> {
  const state = prepareLogMelState(audio);
  for (let start = 0; start < SMART_TURN_NUM_FRAMES; start += ASYNC_FRAME_CHUNK) {
    if (signal?.aborted) throw new Error("Feature extraction aborted.");
    computeLogMelFrames(state, start, Math.min(start + ASYNC_FRAME_CHUNK, SMART_TURN_NUM_FRAMES));
    if (start + ASYNC_FRAME_CHUNK < SMART_TURN_NUM_FRAMES) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  return finalizeLogMelFeatures(state);
}
