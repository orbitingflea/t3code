import { useEffect, useState } from "react";

// Keep just the peaks through the draft → pending → uploaded handoff, never the audio.
const peaks = new Map<string, number[]>();
// The server renames `recording-<ms>.wav` to `recording-<ms>-<duration>ms.m4a` when it compresses it.
const recordingKey = (name: string) => /^recording-\d{13}(?=[-.])/.exec(name)?.[0] ?? name;
export const waveformBars = Array.from({ length: 36 }, (_, i) => String(i));
const MAX_WAVEFORM_SECONDS = 60;
// Covers 60 s of 16 kHz mono PCM16 WAV (1.92 MB) and normal 60 s voice M4As without letting
// large attachments with short declared filenames exhaust browser memory.
export const MAX_WAVEFORM_BYTES = 2 * 1024 * 1024;

export function recordingFile(wav: Uint8Array<ArrayBuffer>) {
  const name = `recording-${Date.now()}.wav`;
  const file = new File([wav], name, { type: "audio/wav" });
  peaks.set(recordingKey(name), wavPeaks(wav.buffer, wav.byteOffset, wav.byteLength));
  if (peaks.size > 64) peaks.delete(peaks.keys().next().value!);
  return file;
}

function wavPeaks(buffer: ArrayBuffer, offset = 0, length = buffer.byteLength) {
  if (length <= 44 || length % 2 !== 0) return [];
  return recordingPeaks(new Int16Array(buffer, offset + 44, (length - 44) / 2), 1);
}

function readMp4Box(view: DataView, at: number, end: number) {
  if (at + 8 > end) return null;
  const size32 = view.getUint32(at, false);
  const type = String.fromCharCode(
    view.getUint8(at + 4),
    view.getUint8(at + 5),
    view.getUint8(at + 6),
    view.getUint8(at + 7),
  );
  let headerLength = 8;
  let size: number;
  if (size32 === 1) {
    if (at + 16 > end) return null;
    headerLength = 16;
    const bigSize = view.getBigUint64(at + 8, false);
    if (bigSize > BigInt(end - at)) return null;
    size = Number(bigSize);
  } else if (size32 === 0) {
    size = end - at;
  } else {
    size = size32;
  }
  if (size < headerLength || at + size > end) return null;
  return { type, contentStart: at + headerLength, end: at + size };
}

export function m4aDurationSeconds(buffer: ArrayBuffer): number | null {
  const view = new DataView(buffer);
  let at = 0;
  for (let boxes = 0; at < view.byteLength && boxes < 64; boxes++) {
    const box = readMp4Box(view, at, view.byteLength);
    if (!box) return null;
    if (box.type === "moov") {
      let childAt = box.contentStart;
      for (let children = 0; childAt < box.end && children < 64; children++) {
        const child = readMp4Box(view, childAt, box.end);
        if (!child) return null;
        if (child.type === "mvhd" && child.contentStart < child.end) {
          const version = view.getUint8(child.contentStart);
          if (version === 0 && child.contentStart + 20 <= child.end) {
            const timescale = view.getUint32(child.contentStart + 12, false);
            const duration = view.getUint32(child.contentStart + 16, false);
            return timescale > 0 && duration > 0 && duration !== 0xffff_ffff
              ? duration / timescale
              : null;
          }
          if (version === 1 && child.contentStart + 32 <= child.end) {
            const timescale = view.getUint32(child.contentStart + 20, false);
            const duration = view.getBigUint64(child.contentStart + 24, false);
            return timescale > 0 && duration > 0n && duration !== 0xffff_ffff_ffff_ffffn
              ? Number(duration) / timescale
              : null;
          }
          return null;
        }
        childAt = child.end;
      }
      return null;
    }
    at = box.end;
  }
  return null;
}

export async function m4aPeaks(buffer: ArrayBuffer) {
  if (buffer.byteLength > MAX_WAVEFORM_BYTES) return [];
  const containerDuration = m4aDurationSeconds(buffer);
  // Allow 1 s slack for AAC encoder priming on 60 s recordings.
  if (containerDuration === null || containerDuration > MAX_WAVEFORM_SECONDS + 1) return [];
  try {
    const audio = await new OfflineAudioContext(1, 1, 16_000).decodeAudioData(buffer);
    return recordingPeaks(audio.getChannelData(0), 32_768);
  } catch {
    // Some Chromium builds have no AAC decoder.
    return [];
  }
}

/** `scale` brings a sample to the 16-bit range. */
function recordingPeaks(samples: Int16Array | Float32Array, scale: number) {
  const bars = waveformBars.length;
  const values = waveformBars.map((_, i) => {
    const end = Math.floor(((i + 1) * samples.length) / bars);
    let energy = 0;
    for (let j = Math.floor((i * samples.length) / bars); j < end; j++) {
      energy += (samples[j]! * scale) ** 2;
    }
    return energy;
  });
  const max = Math.max(1, ...values);
  return values.map((peak) => Math.sqrt(peak / max));
}

export function shouldStreamVoiceSource(input: {
  readonly source: File | string | undefined;
  readonly cached: boolean;
  readonly duration: number | null | undefined;
  readonly sizeBytes?: number | undefined;
}): boolean {
  if (typeof input.source !== "string") return false;
  return (
    input.cached ||
    (input.duration ?? 0) > MAX_WAVEFORM_SECONDS ||
    (input.sizeBytes !== undefined && input.sizeBytes > MAX_WAVEFORM_BYTES)
  );
}

export async function readBoundedAudio(
  url: string,
  signal: AbortSignal,
  limit = MAX_WAVEFORM_BYTES,
): Promise<Blob> {
  const request = new AbortController();
  const forwardAbort = () => request.abort();
  if (signal.aborted) {
    request.abort();
  } else {
    signal.addEventListener("abort", forwardAbort, { once: true });
  }
  try {
    const response = await fetch(url, { signal: request.signal });
    if (!response.ok) throw new Error("Audio unavailable");
    const contentLengthHeader = response.headers.get("content-length");
    if (contentLengthHeader !== null) {
      const contentLength = Number(contentLengthHeader);
      if (Number.isFinite(contentLength) && contentLength > limit) {
        request.abort();
        void response.body?.cancel().catch(() => undefined);
        throw new Error("Audio too large for waveform");
      }
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (!response.body) {
      const blob = await response.blob();
      if (blob.size > limit) throw new Error("Audio too large for waveform");
      return blob;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > limit) {
          request.abort();
          throw new Error("Audio too large for waveform");
        }
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    return new Blob(chunks, contentType ? { type: contentType } : undefined);
  } finally {
    signal.removeEventListener("abort", forwardAbort);
  }
}

export function useVoiceSource(
  name: string,
  duration: number | null | undefined,
  file: File | null | undefined,
  src: string | undefined,
  sizeBytes?: number | undefined,
) {
  const cached = peaks.get(recordingKey(name));
  const [preview, setPreview] = useState<{
    source: File | string;
    url: string;
    peaks: number[];
  } | null>(null);
  const source = file ?? src;
  const compressed = name.endsWith(".m4a");
  const stream = shouldStreamVoiceSource({
    source,
    cached: cached !== undefined,
    duration,
    sizeBytes: file?.size ?? sizeBytes,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the local playback URL and aborts history reads on unmount
  useEffect(() => {
    if (duration == null || !source || stream) return;
    const controller = new AbortController();
    let url: string | undefined;
    async function load(input: File | string) {
      const blob =
        typeof input === "string"
          ? await readBoundedAudio(input, controller.signal, MAX_WAVEFORM_BYTES)
          : input;
      const read = compressed ? m4aPeaks : wavPeaks;
      const values =
        cached ?? (blob.size <= MAX_WAVEFORM_BYTES ? await read(await blob.arrayBuffer()) : []);
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setPreview({ source: input, url, peaks: values });
    }
    void load(source).catch(() => {
      if (!controller.signal.aborted && typeof source === "string")
        setPreview({ source, url: source, peaks: [] });
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [cached, compressed, duration, source, stream]);

  if (preview && preview.source === source) return preview;
  return { url: duration == null || stream ? src : undefined, peaks: cached };
}
