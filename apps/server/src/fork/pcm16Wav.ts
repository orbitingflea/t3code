const TAG_RIFF = 0x52494646;
const TAG_WAVE = 0x57415645;
const TAG_FMT = 0x666d7420;
const TAG_DATA = 0x64617461;

type Pcm16Wav =
  | {
      readonly ok: true;
      readonly sampleRate: number;
      readonly channels: number;
      /** Whole little-endian frames, at least one. */
      readonly s16le: Uint8Array;
    }
  | { readonly ok: false; readonly reason: string };

const invalid = (reason: string): Pcm16Wav => ({ ok: false, reason });

export function readPcm16Wav(bytes: Uint8Array): Pcm16Wav {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    bytes.byteLength < 12 ||
    view.getUint32(0, false) !== TAG_RIFF ||
    view.getUint32(8, false) !== TAG_WAVE
  ) {
    return invalid("Audio is not a WAV file.");
  }
  const riffEnd = 8 + view.getUint32(4, true);
  if (riffEnd > bytes.byteLength) return invalid("WAV file is truncated.");

  let format: { readonly sampleRate: number; readonly channels: number } | undefined;
  let s16le: Uint8Array | undefined;
  for (let offset = 12; offset + 8 <= riffEnd;) {
    const tag = view.getUint32(offset, false);
    const size = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const end = start + size;
    if (end > riffEnd) return invalid("WAV chunk exceeds the file length.");
    if (tag === TAG_FMT) {
      if (format !== undefined) return invalid("WAV file must hold one format chunk.");
      if (
        size < 16 ||
        view.getUint16(start, true) !== 1 ||
        view.getUint16(start + 14, true) !== 16
      ) {
        return invalid("WAV audio must be 16-bit PCM.");
      }
      const channels = view.getUint16(start + 2, true);
      const sampleRate = view.getUint32(start + 4, true);
      if (channels === 0 || sampleRate === 0) {
        return invalid("WAV format must specify non-zero channels and sample rate.");
      }
      format = { channels, sampleRate };
    } else if (tag === TAG_DATA) {
      if (s16le !== undefined) return invalid("WAV file must hold one data chunk.");
      s16le = bytes.subarray(start, end);
    }
    offset = end + (size & 1);
  }
  if (format === undefined || s16le === undefined) {
    return invalid("WAV file is missing its format or data chunk.");
  }
  if (s16le.byteLength === 0 || s16le.byteLength % (format.channels * 2) !== 0) {
    return invalid("WAV data must hold whole, non-empty audio frames.");
  }
  return { ok: true, ...format, s16le };
}
