import { describe, expect, it } from "vite-plus/test";

import { encodeSpeechWav } from "@t3tools/shared/speech";
import { readPcm16Wav } from "./pcm16Wav.ts";

const chunk = (tag: string, body: Uint8Array) => {
  const out = Buffer.alloc(8 + body.byteLength + (body.byteLength & 1));
  out.write(tag, 0, "latin1");
  out.writeUInt32LE(body.byteLength, 4);
  out.set(body, 8);
  return out;
};

const riff = (...chunks: ReadonlyArray<Uint8Array>) => {
  const body = Buffer.concat([Buffer.from("WAVE", "latin1"), ...chunks]);
  return chunk("RIFF", body);
};

const speech = Buffer.from(encodeSpeechWav(new Float32Array([0.5, -0.5])));
const format = speech.subarray(12, 36);
const data = speech.subarray(36);
const stereo = Buffer.from(format);
stereo.writeUInt16LE(2, 10);
const zeroSampleRate = Buffer.from(format);
zeroSampleRate.writeUInt32LE(0, 12);
const zeroChannels = Buffer.from(format);
zeroChannels.writeUInt16LE(0, 10);

describe("readPcm16Wav", () => {
  it("reads the format and samples around other chunks and trailing bytes", () => {
    const expected = { ok: true, sampleRate: 16_000, channels: 1 };
    for (const wav of [
      speech,
      riff(format, chunk("LIST", Buffer.from([1, 2, 3])), data),
      Buffer.concat([speech, data]),
    ]) {
      const read = readPcm16Wav(wav);
      expect(read).toMatchObject(expected);
      if (read.ok) expect(Buffer.from(read.s16le)).toEqual(data.subarray(8));
    }
  });

  it.each([
    ["an empty file", Buffer.alloc(0)],
    ["another container", chunk("OggS", Buffer.from("WAVE", "latin1"))],
    ["a file shorter than it declares", speech.subarray(0, -2)],
    ["no samples", riff(format, chunk("data", Buffer.alloc(0)))],
    ["half a sample", riff(format, chunk("data", Buffer.alloc(3)))],
    ["half a stereo frame", riff(stereo, chunk("data", Buffer.alloc(2)))],
    ["zero sample rate", riff(zeroSampleRate, data)],
    ["zero channels", riff(zeroChannels, data)],
    ["two format chunks", riff(format, format, data)],
    ["two data chunks", riff(format, data, data)],
    ["no format", riff(data)],
  ])("rejects %s", (_name, wav) => {
    expect(readPcm16Wav(wav).ok).toBe(false);
  });
});
