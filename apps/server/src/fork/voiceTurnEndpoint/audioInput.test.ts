import { encodeSpeechPcm16, encodeSpeechWav } from "@t3tools/shared/speech";
import { describe, expect, it } from "vite-plus/test";

import { decodeTurnEndpointAudio } from "./audioInput.ts";

function buildWavWithExtraChunk(samples: Float32Array): Uint8Array {
  const base = encodeSpeechWav(samples);
  const riffHeader = base.subarray(0, 12);
  const fmtChunk = base.subarray(12, 36);
  const dataChunk = base.subarray(36);
  const junkBody = new Uint8Array([1, 2, 3]);
  const junkChunk = new Uint8Array(8 + junkBody.length + 1);
  const junkView = new DataView(junkChunk.buffer);
  junkView.setUint32(0, 0x4a554e4b, false);
  junkView.setUint32(4, junkBody.length, true);
  junkChunk.set(junkBody, 8);

  const out = new Uint8Array(
    riffHeader.length + fmtChunk.length + junkChunk.length + dataChunk.length,
  );
  out.set(riffHeader, 0);
  out.set(fmtChunk, riffHeader.length);
  out.set(junkChunk, riffHeader.length + fmtChunk.length);
  out.set(dataChunk, riffHeader.length + fmtChunk.length + junkChunk.length);
  new DataView(out.buffer).setUint32(4, out.byteLength - 8, true);
  return out;
}

describe("decodeTurnEndpointAudio", () => {
  it("decodes raw 16 kHz mono PCM16 payloads", () => {
    const input = Float32Array.from([0, 0.5, -0.5, 1, -1]);
    const pcm16 = encodeSpeechPcm16(input);

    for (const contentType of [undefined, "application/octet-stream"]) {
      const decoded = decodeTurnEndpointAudio(pcm16, contentType);
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) continue;
      expect(decoded.samples.length).toBe(input.length);
      expect(decoded.samples[0]).toBeCloseTo(0, 4);
      expect(decoded.samples[1]).toBeCloseTo(0.5, 3);
      expect(decoded.samples[2]).toBeCloseTo(-0.5, 3);
      expect(decoded.samples[4]).toBeCloseTo(-1, 4);
    }
  });

  it("decodes standard and multi-chunk 16 kHz mono PCM16 WAV payloads", () => {
    const input = Float32Array.from([0.25, -0.25, 0.75, -0.75]);
    for (const wav of [encodeSpeechWav(input), buildWavWithExtraChunk(input)]) {
      const decoded = decodeTurnEndpointAudio(wav, "audio/wav; charset=binary");
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) continue;
      expect(decoded.samples.length).toBe(input.length);
      expect(decoded.samples[0]).toBeCloseTo(0.25, 3);
      expect(decoded.samples[1]).toBeCloseTo(-0.25, 3);
      expect(decoded.samples[2]).toBeCloseTo(0.75, 3);
      expect(decoded.samples[3]).toBeCloseTo(-0.75, 3);
    }
  });

  it("rejects empty, misaligned, wrong-format WAV, and unsupported content types", () => {
    expect(decodeTurnEndpointAudio(new Uint8Array(0), "application/octet-stream").ok).toBe(false);
    expect(decodeTurnEndpointAudio(new Uint8Array(3), "application/octet-stream").ok).toBe(false);
    expect(decodeTurnEndpointAudio(new Uint8Array(10), "audio/wav").ok).toBe(false);
    expect(decodeTurnEndpointAudio(new Uint8Array(4), "application/json").ok).toBe(false);
    expect(decodeTurnEndpointAudio(new Uint8Array(4), "audio/l16; rate=16000; channels=1").ok).toBe(
      false,
    );

    const baseWav = encodeSpeechWav(Float32Array.from([0.5, -0.5]));
    const trailingData = baseWav.subarray(36);
    const withTrailing = new Uint8Array(baseWav.length + trailingData.length);
    withTrailing.set(baseWav, 0);
    withTrailing.set(trailingData, baseWav.length);
    withTrailing.fill(0, baseWav.length + 8);
    const bounded = decodeTurnEndpointAudio(withTrailing, "audio/wav");
    expect(bounded.ok).toBe(true);
    if (bounded.ok) {
      expect(bounded.samples[0]).toBeCloseTo(0.5, 3);
    }

    const wrongRate = encodeSpeechWav(Float32Array.from([0.1, 0.2]));
    new DataView(wrongRate.buffer).setUint32(24, 44_100, true);
    expect(decodeTurnEndpointAudio(wrongRate, "audio/wav").ok).toBe(false);

    const stereo = encodeSpeechWav(Float32Array.from([0.1, 0.2]));
    new DataView(stereo.buffer).setUint16(22, 2, true);
    expect(decodeTurnEndpointAudio(stereo, "audio/wav").ok).toBe(false);
  });
});
