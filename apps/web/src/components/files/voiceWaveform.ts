import { useEffect, useState } from "react";

// Keep just the peaks through the draft → pending → uploaded handoff, never the audio.
const peaks = new Map<string, number[]>();
// The server renames `recording-<ms>.wav` to `recording-<ms>-<duration>ms.m4a` when it compresses it.
const recordingKey = (name: string) => /^recording-\d{13}(?=[-.])/.exec(name)?.[0] ?? name;
export const waveformBars = Array.from({ length: 36 }, (_, i) => String(i));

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

async function m4aPeaks(buffer: ArrayBuffer) {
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

export function useVoiceSource(
  name: string,
  duration: number | null | undefined,
  file: File | null | undefined,
  src: string | undefined,
) {
  const cached = peaks.get(recordingKey(name));
  const [preview, setPreview] = useState<{
    source: File | string;
    url: string;
    peaks: number[];
  } | null>(null);
  const source = file ?? src;
  const compressed = name.endsWith(".m4a");
  const stream = typeof source === "string" && (cached !== undefined || (duration ?? 0) > 60);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the local playback URL and aborts history reads on unmount
  useEffect(() => {
    if (duration == null || !source || stream) return;
    const controller = new AbortController();
    let url: string | undefined;
    async function load(input: File | string) {
      const blob =
        typeof input === "string"
          ? await fetch(input, { signal: controller.signal }).then((response) => {
              if (!response.ok) throw new Error("Audio unavailable");
              return response.blob();
            })
          : input;
      const read = compressed ? m4aPeaks : wavPeaks;
      const values = cached ?? (await read(await blob.arrayBuffer()));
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
