import { SERVER_MODEL_DICTATION_MAX_AUDIO_BYTES } from "@t3tools/contracts/fork/voiceTranscription";
import type { SpeechUpload } from "@t3tools/shared/speech";

const WAV_HEADER_BYTES = 44;
const SAMPLE_RATE_HZ = 16_000;
const FRAME_SAMPLES = SAMPLE_RATE_HZ / 10;
const FRAME_HALF_SAMPLES = FRAME_SAMPLES / 2;
const ENERGY_SAMPLE_STRIDE = 4;
const PAUSE_SEARCH_SAMPLES = 30 * SAMPLE_RATE_HZ;
const MAX_SERVER_MODEL_SAMPLES = Math.floor(
  (SERVER_MODEL_DICTATION_MAX_AUDIO_BYTES - WAV_HEADER_BYTES) / 2,
);

const ENDS_WITH_SPACELESS_SCRIPT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]$/u;
const STARTS_WITH_SPACELESS_SCRIPT =
  /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

function findQuietestCutSample(
  view: DataView,
  bytesPerSample: 2 | 4,
  chunkLimitSample: number,
): number {
  const searchStartSample = chunkLimitSample - PAUSE_SEARCH_SAMPLES;
  let lowestEnergy = Infinity;
  let bestCutSample = chunkLimitSample;
  for (
    let frameStart = chunkLimitSample - FRAME_SAMPLES;
    frameStart >= searchStartSample;
    frameStart -= FRAME_SAMPLES
  ) {
    let frameEnergy = 0;
    for (
      let sampleIndex = frameStart;
      sampleIndex < frameStart + FRAME_SAMPLES;
      sampleIndex += ENERGY_SAMPLE_STRIDE
    ) {
      const sample =
        bytesPerSample === 2
          ? view.getInt16(sampleIndex * 2, true)
          : view.getFloat32(sampleIndex * 4, true);
      frameEnergy += sample * sample;
    }
    if (frameEnergy < lowestEnergy) {
      lowestEnergy = frameEnergy;
      bestCutSample = frameStart + FRAME_HALF_SAMPLES;
    }
  }
  return bestCutSample;
}

export function splitServerModelPcm(pcm: SpeechUpload): ReadonlyArray<SpeechUpload> {
  if ("m4a" in pcm) return [pcm];
  const isPcm16 = "s16le" in pcm;
  const bytes = isPcm16 ? pcm.s16le : pcm;
  const bytesPerSample: 2 | 4 = isPcm16 ? 2 : 4;
  if (bytes.byteLength <= MAX_SERVER_MODEL_SAMPLES * bytesPerSample) return [pcm];

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const totalSamples = Math.floor(bytes.byteLength / bytesPerSample);
  const chunks: Array<SpeechUpload> = [];
  for (let startSample = 0; startSample < totalSamples;) {
    const chunkLimitSample = Math.min(totalSamples, startSample + MAX_SERVER_MODEL_SAMPLES);
    const cutSample =
      chunkLimitSample < totalSamples
        ? findQuietestCutSample(view, bytesPerSample, chunkLimitSample)
        : totalSamples;
    const slice = bytes.subarray(
      startSample * bytesPerSample,
      cutSample === totalSamples ? bytes.byteLength : cutSample * bytesPerSample,
    );
    chunks.push(isPcm16 ? { s16le: slice } : slice);
    startSample = cutSample;
  }
  return chunks;
}

export function joinServerModelTranscripts(
  results: ReadonlyArray<{ readonly text: string }>,
): string {
  let joined = "";
  for (const result of results) {
    const part = result.text.trim();
    if (part.length === 0) continue;
    if (joined.length === 0) {
      joined = part;
      continue;
    }
    const separator =
      ENDS_WITH_SPACELESS_SCRIPT.test(joined) || STARTS_WITH_SPACELESS_SCRIPT.test(part) ? "" : " ";
    joined += `${separator}${part}`;
  }
  return joined;
}
