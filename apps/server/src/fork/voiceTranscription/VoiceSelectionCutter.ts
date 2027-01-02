import type { ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import { extractLiveVoiceContext } from "@t3tools/shared/fork/liveVoicePrompt";
import {
  type LiveVoiceAudioPieces,
  liveVoiceSelectionsOf,
} from "@t3tools/shared/fork/liveVoiceSelections";
import { chatVoiceAttachments } from "@t3tools/shared/fork/voiceTranscription";
import { makeVoiceDecoder } from "@t3tools/shared/m4a";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { createPendingAttachmentId, resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import { readPcm16Wav } from "../pcm16Wav.ts";

const SAMPLE_RATE = 16_000;
const MAX_PCM_BYTES = 64 * 1024 * 1024;
const MAX_AUDIO_FILE_BYTES = MAX_PCM_BYTES + 64 * 1024;
const FRAME_SAMPLES = SAMPLE_RATE / 50;
const MIN_SPEECH_FRAMES = 4;
const MIN_SPEECH_RMS = 60;

function frameLoudness(s16le: Uint8Array): ReadonlyArray<number> {
  const view = new DataView(s16le.buffer, s16le.byteOffset, s16le.byteLength);
  const frames: number[] = [];
  for (let start = 0; start + FRAME_SAMPLES * 2 <= s16le.byteLength; start += FRAME_SAMPLES * 2) {
    let sum = 0;
    for (let offset = start; offset < start + FRAME_SAMPLES * 2; offset += 2) {
      sum += view.getInt16(offset, true) ** 2;
    }
    frames.push(Math.sqrt(sum / FRAME_SAMPLES));
  }
  return frames;
}

/**
 * Splits 16 kHz mono speech at the selections, keeping every sample. Silence joins the piece next
 * to it, so selections made in one pause share one split. Null when nothing was said on either side.
 */
export function splitAtSelections(
  s16le: Uint8Array,
  timesMs: ReadonlyArray<number>,
): { readonly pieces: ReadonlyArray<Uint8Array>; readonly before: ReadonlyArray<number> } | null {
  const loudness = frameLoudness(s16le);
  const sorted = loudness.toSorted((left, right) => left - right);
  const threshold = Math.max(MIN_SPEECH_RMS, (sorted[Math.floor(sorted.length * 0.9)] ?? 0) * 0.12);
  const hasSpeech = (from: number, to: number) =>
    loudness
      .slice(Math.round(from / 2 / FRAME_SAMPLES), Math.round(to / 2 / FRAME_SAMPLES))
      .filter((rms) => rms > threshold).length >= MIN_SPEECH_FRAMES;

  const ends: number[] = [];
  let heardUntil = 0;
  const before = timesMs.map((atMs) => {
    const cut = Math.max(
      heardUntil,
      Math.min(s16le.byteLength, Math.round((atMs / 1000) * SAMPLE_RATE) * 2),
    );
    if (hasSpeech(heardUntil, cut)) ends.push(cut);
    heardUntil = cut;
    return ends.length;
  });
  if (hasSpeech(heardUntil, s16le.byteLength)) ends.push(s16le.byteLength);
  if (ends.length < 2) return null;
  ends[ends.length - 1] = s16le.byteLength;
  return {
    pieces: ends.map((end, index) => s16le.subarray(ends[index - 1] ?? 0, end)),
    before,
  };
}

interface CutVoiceMessage {
  readonly message: OrchestrationV2ConversationMessage;
  readonly audioPieces: LiveVoiceAudioPieces;
}

/** Gives a model that hears the recording its speech split at the user's on-screen selections. */
export class VoiceSelectionCutter extends Context.Service<
  VoiceSelectionCutter,
  {
    /** None when the whole recording should be sent instead. */
    readonly cut: (
      message: OrchestrationV2ConversationMessage,
    ) => Effect.Effect<Option.Option<CutVoiceMessage>>;
  }
>()("t3/fork/voiceTranscription/VoiceSelectionCutter") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const decodeVoice = yield* makeVoiceDecoder;

  const readPcm = Effect.fn("VoiceSelectionCutter.readPcm")(function* (path: string) {
    const info = yield* fileSystem.stat(path);
    if (info.size > MAX_AUDIO_FILE_BYTES) return Option.none<Uint8Array>();
    const bytes = yield* fileSystem.readFile(path);
    const wav = readPcm16Wav(bytes);
    if (!wav.ok) return yield* decodeVoice(bytes, MAX_PCM_BYTES);
    return wav.sampleRate === SAMPLE_RATE &&
      wav.channels === 1 &&
      wav.s16le.byteLength <= MAX_PCM_BYTES
      ? Option.some(wav.s16le)
      : Option.none<Uint8Array>();
  });

  const cut = Effect.fn("VoiceSelectionCutter.cut")(
    function* (message: OrchestrationV2ConversationMessage) {
      const voice = extractLiveVoiceContext(message.context);
      const selections = liveVoiceSelectionsOf(voice);
      const recordings = chatVoiceAttachments(message);
      // The fast agent follows a list of times in one recording better than a split one.
      if (voice?.duplex?.track === "fast" || recordings.length !== 1) return Option.none();
      if (
        selections.some((selection) => selection.atMs === undefined) ||
        !selections.some((selection) => (selection.atMs ?? 0) > 0)
      ) {
        return Option.none();
      }
      const timesMs = selections.map((selection) => selection.atMs!);
      const [recording] = recordings;
      const path = resolveAttachmentPath({ attachmentsDir, attachment: recording! });
      const s16le = path === null ? Option.none<Uint8Array>() : yield* readPcm(path);
      const split = Option.isNone(s16le) ? null : splitAtSelections(s16le.value, timesMs);
      if (split === null) return Option.none();

      const attachments: ChatFileAttachment[] = [];
      for (const [index, piece] of split.pieces.entries()) {
        const wav = encodeSpeechWav({ s16le: piece });
        // A pending attachment is removed a day later; the message itself keeps the recording.
        const attachment: ChatFileAttachment = {
          type: "file",
          id: createPendingAttachmentId("wav"),
          name: `recording-part-${index + 1}.wav`,
          mimeType: "audio/wav",
          sizeBytes: wav.byteLength,
        };
        const piecePath = resolveAttachmentPath({ attachmentsDir, attachment });
        if (piecePath === null) return Option.none();
        yield* fileSystem.writeFile(piecePath, wav);
        attachments.push(attachment);
      }
      return Option.some({
        message: {
          ...message,
          attachments: message.attachments.flatMap((attachment) =>
            attachment.id === recording!.id ? attachments : [attachment],
          ),
        },
        audioPieces: { count: split.pieces.length, before: split.before },
      });
    },
    (effect, message) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not split a voice message at its selections", {
            messageId: message.id,
            cause,
          }).pipe(Effect.as(Option.none<CutVoiceMessage>())),
        ),
      ),
  );

  return VoiceSelectionCutter.of({ cut });
});

export const layer = Layer.effect(VoiceSelectionCutter, make);
