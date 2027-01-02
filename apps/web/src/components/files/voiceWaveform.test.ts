import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  MAX_WAVEFORM_BYTES,
  m4aDurationSeconds,
  m4aPeaks,
  readBoundedAudio,
  shouldStreamVoiceSource,
} from "./voiceWaveform";

function mp4Box(type: string, body: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(8 + body.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.byteLength, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  return out;
}

function makeM4aContainer(input: {
  readonly timescale: number;
  readonly duration: number;
  readonly version?: 0 | 1;
  readonly moovAfterMdat?: boolean;
}): ArrayBuffer {
  const version = input.version ?? 0;
  const mvhdBody = new Uint8Array(version === 0 ? 100 : 112);
  const view = new DataView(mvhdBody.buffer);
  mvhdBody[0] = version;
  if (version === 0) {
    view.setUint32(12, input.timescale, false);
    view.setUint32(16, input.duration, false);
  } else {
    view.setUint32(20, input.timescale, false);
    view.setBigUint64(24, BigInt(input.duration), false);
  }
  const ftyp = mp4Box("ftyp", new Uint8Array([0x4d, 0x34, 0x41, 0x20, 0, 0, 0, 0]));
  const mdat = mp4Box("mdat", new Uint8Array(16));
  const moov = mp4Box("moov", mp4Box("mvhd", mvhdBody));
  const parts = input.moovAfterMdat ? [ftyp, mdat, moov] : [ftyp, moov, mdat];
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out.buffer;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("voiceWaveform bounds", () => {
  it("streams instead of auto-downloading when sizeBytes exceeds the waveform cap", () => {
    expect(
      shouldStreamVoiceSource({
        source: "https://example.test/recording-1788000000000-5000ms.m4a",
        cached: false,
        duration: 5,
        sizeBytes: MAX_WAVEFORM_BYTES + 1,
      }),
    ).toBe(true);

    expect(
      shouldStreamVoiceSource({
        source: "https://example.test/recording-1788000000000-5000ms.m4a",
        cached: false,
        duration: 5,
        sizeBytes: 250_000,
      }),
    ).toBe(false);
  });

  it("aborts downloads when Content-Length or streamed bytes exceed the limit", async () => {
    const controller = new AbortController();
    let aborted = false;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
        });
        return Promise.resolve(
          new Response(new Uint8Array(16), {
            status: 200,
            headers: { "content-length": String(MAX_WAVEFORM_BYTES + 1024) },
          }),
        );
      }),
    );

    await expect(
      readBoundedAudio("https://example.test/big.m4a", controller.signal),
    ).rejects.toThrow(/too large/i);
    expect(aborted).toBe(true);
    expect(controller.signal.aborted).toBe(false);

    let chunksRead = 0;
    let streamAborted = false;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => {
        init?.signal?.addEventListener("abort", () => {
          streamAborted = true;
        });
        const body = new ReadableStream<Uint8Array<ArrayBuffer>>(
          {
            pull(ctrl) {
              chunksRead += 1;
              ctrl.enqueue(new Uint8Array(64));
            },
          },
          new CountQueuingStrategy({ highWaterMark: 0 }),
        );
        return Promise.resolve(new Response(body, { status: 200 }));
      }),
    );

    await expect(
      readBoundedAudio("https://example.test/stream.m4a", controller.signal, 100),
    ).rejects.toThrow(/too large/i);
    expect(chunksRead).toBe(2);
    expect(streamAborted).toBe(true);
    expect(controller.signal.aborted).toBe(false);
  });

  it("reads MP4 mvhd duration and skips decodeAudioData when container duration exceeds 61s", async () => {
    const shortM4a = makeM4aContainer({ timescale: 16_000, duration: 16_000 * 30 });
    const longM4a = makeM4aContainer({
      timescale: 1_000,
      duration: 600_000,
      version: 1,
      moovAfterMdat: true,
    });
    expect(m4aDurationSeconds(shortM4a)).toBe(30);
    expect(m4aDurationSeconds(longM4a)).toBe(600);

    const decodeAudioData = vi.fn(async () => ({
      getChannelData: () => new Float32Array(360).fill(0.5),
    }));
    vi.stubGlobal(
      "OfflineAudioContext",
      class {
        decodeAudioData = decodeAudioData;
      },
    );

    expect(await m4aPeaks(longM4a)).toEqual([]);
    expect(decodeAudioData).not.toHaveBeenCalled();

    const peaks = await m4aPeaks(shortM4a);
    expect(decodeAudioData).toHaveBeenCalledTimes(1);
    expect(peaks).toHaveLength(36);
  });
});
