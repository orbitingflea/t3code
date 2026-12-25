import { describe, expect, it } from "vite-plus/test";

import {
  computeWhisperLogMelFeatures,
  SMART_TURN_NUM_FRAMES,
  SMART_TURN_NUM_MELS,
  SMART_TURN_TARGET_SAMPLES,
  truncateOrLeftPadAudio,
} from "./whisperLogMel.ts";

describe("whisperLogMel", () => {
  it("left-pads short audio and keeps the trailing 8 seconds of long audio", () => {
    const short = Float32Array.from([0.25, -0.5, 0.75]);
    const padded = truncateOrLeftPadAudio(short);
    expect(padded.length).toBe(SMART_TURN_TARGET_SAMPLES);
    expect(padded[0]).toBe(0);
    expect(padded[SMART_TURN_TARGET_SAMPLES - 4]).toBe(0);
    expect([...padded.subarray(SMART_TURN_TARGET_SAMPLES - 3)]).toEqual([0.25, -0.5, 0.75]);

    const long = new Float32Array(SMART_TURN_TARGET_SAMPLES + 500);
    long[0] = 0.9;
    long[500] = 0.2;
    long[long.length - 1] = -0.3;
    const truncated = truncateOrLeftPadAudio(long);
    expect(truncated.length).toBe(SMART_TURN_TARGET_SAMPLES);
    expect(truncated[0]).toBeCloseTo(0.2, 6);
    expect(truncated[truncated.length - 1]).toBeCloseTo(-0.3, 6);
  });

  it("matches upstream Whisper log-mel features for deterministic audio and stays finite on silence", async () => {
    const silence = await computeWhisperLogMelFeatures(new Float32Array(16_000));
    expect(silence.length).toBe(SMART_TURN_NUM_MELS * SMART_TURN_NUM_FRAMES);
    expect(silence.every(Number.isFinite)).toBe(true);

    const tone = new Float32Array(16_000);
    for (let i = 0; i < tone.length; i += 1) {
      const t = i / 16_000;
      tone[i] = 0.4 * Math.sin(2 * Math.PI * 440 * t) + 0.2 * Math.sin(2 * Math.PI * 1000 * t);
    }
    const mel = await computeWhisperLogMelFeatures(tone);
    expect(mel.length).toBe(SMART_TURN_NUM_MELS * SMART_TURN_NUM_FRAMES);

    const at = (m: number, frame: number) => mel[m * SMART_TURN_NUM_FRAMES + frame]!;
    expect(at(0, 0)).toBeCloseTo(-0.1344796, 5);
    expect(at(0, 699)).toBeCloseTo(0.7900056, 5);
    expect(at(0, 750)).toBeCloseTo(-0.1344796, 5);
    expect(at(15, 750)).toBeCloseTo(-0.1344796, 5);
    expect(at(79, 799)).toBeCloseTo(0.0013751, 5);

    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    for (const value of mel) {
      if (value < min) min = value;
      if (value > max) max = value;
      sum += value;
    }
    expect(min).toBeCloseTo(-0.1344796, 5);
    expect(max).toBeCloseTo(1.8655204, 5);
    expect(sum / mel.length).toBeCloseTo(-0.1091326, 5);
  });
});
