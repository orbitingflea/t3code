import { VOICE_TURN_ENDPOINT_SAMPLE_RATE } from "@t3tools/contracts/fork/voiceTurnEndpoint";

const RIFF_TAG = 0x52494646;
const WAVE_TAG = 0x57415645;
const FMT_TAG = 0x666d7420;
const DATA_TAG = 0x64617461;

const WAV_CONTENT_TYPES = new Set(["audio/wav", "audio/x-wav"]);

export type DecodedTurnAudio =
  | { readonly ok: true; readonly samples: Float32Array }
  | { readonly ok: false; readonly reason: string };

function pcm16BytesToFloat32(bytes: Uint8Array): DecodedTurnAudio {
  if (bytes.byteLength === 0 || bytes.byteLength % 2 !== 0) {
    return { ok: false, reason: "Audio payload must be non-empty 16-bit PCM." };
  }
  const count = bytes.byteLength / 2;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const samples = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    samples[i] = view.getInt16(i * 2, true) / 32768;
  }
  return { ok: true, samples };
}

function decodeWav16kMonoPcm16(bytes: Uint8Array): DecodedTurnAudio {
  if (bytes.byteLength < 44) {
    return { ok: false, reason: "WAV payload is truncated." };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, false) !== RIFF_TAG || view.getUint32(8, false) !== WAVE_TAG) {
    return { ok: false, reason: "Invalid WAV header." };
  }
  const riffEnd = Math.min(bytes.byteLength, 8 + view.getUint32(4, true));
  if (riffEnd < 44) {
    return { ok: false, reason: "WAV payload is truncated." };
  }

  let validFmt = false;
  let data: Uint8Array | undefined;
  let offset = 12;
  while (offset + 8 <= riffEnd) {
    const chunkId = view.getUint32(offset, false);
    const chunkSize = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const end = start + chunkSize;
    if (end > riffEnd) {
      return { ok: false, reason: "WAV chunk exceeds payload length." };
    }
    if (chunkId === FMT_TAG) {
      if (chunkSize < 16) return { ok: false, reason: "WAV fmt chunk is too short." };
      const format = view.getUint16(start, true);
      const channels = view.getUint16(start + 2, true);
      const sampleRate = view.getUint32(start + 4, true);
      const bitsPerSample = view.getUint16(start + 14, true);
      if (
        format !== 1 ||
        channels !== 1 ||
        sampleRate !== VOICE_TURN_ENDPOINT_SAMPLE_RATE ||
        bitsPerSample !== 16
      ) {
        return {
          ok: false,
          reason: `WAV audio must be ${VOICE_TURN_ENDPOINT_SAMPLE_RATE} Hz mono 16-bit PCM.`,
        };
      }
      validFmt = true;
    } else if (chunkId === DATA_TAG) {
      data = bytes.subarray(start, end);
    }
    offset = end + (chunkSize & 1);
  }
  if (!validFmt || data === undefined) {
    return { ok: false, reason: "WAV payload is missing fmt or data chunk." };
  }
  return pcm16BytesToFloat32(data);
}

export function decodeTurnEndpointAudio(
  bytes: Uint8Array,
  contentType: string | undefined,
): DecodedTurnAudio {
  const mime = contentType?.split(";", 1)[0]?.trim().toLowerCase();
  if (mime !== undefined && WAV_CONTENT_TYPES.has(mime)) {
    return decodeWav16kMonoPcm16(bytes);
  }
  if (mime === undefined || mime === "" || mime === "application/octet-stream") {
    return pcm16BytesToFloat32(bytes);
  }
  return {
    ok: false,
    reason: "Unsupported audio content type; expected audio/wav or application/octet-stream.",
  };
}
