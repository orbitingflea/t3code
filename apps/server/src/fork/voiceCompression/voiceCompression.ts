import { ChatAttachmentId, type ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import { isChatVoiceAttachment } from "@t3tools/shared/fork/voiceTranscription";
import { findVoiceDecoder, hasM4aHeader } from "@t3tools/shared/m4a";
import { m4aRecordingName, voiceMessageDuration } from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { createAttachmentId, resolveAttachmentPath } from "../../attachmentStore.ts";

const VOICE_M4A_MIME_TYPE = "audio/mp4";

/**
 * Encodes recorder WAVs as M4A (AAC). Every failure, including a host without FFmpeg, gives none,
 * and the caller keeps the WAV.
 */
export const makeVoiceCompressor = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const compressFile = Effect.fn("VoiceCompressor.compressFile")(
    function* (wavPath: string) {
      const executable = yield* findVoiceDecoder;
      if (!executable) return Option.none<Uint8Array>();
      // The MP4 index moves to the front on close, so the output must be a seekable file.
      const m4aPath = yield* fs.makeTempFileScoped({ suffix: ".m4a" });
      const args = ["-nostdin", "-y", "-v", "error", "-xerror", "-protocol_whitelist", "file"];
      args.push(
        "-f",
        "wav",
        "-threads",
        "1",
        "-i",
        wavPath,
        "-map",
        "0:a:0",
        "-map_metadata",
        "-1",
      );
      // An eighth of the recorder's 256 kbit/s. The fast coder halves the wait before a send.
      args.push("-c:a", "aac", "-aac_coder", "fast", "-b:a", "32k", "-threads", "1");
      args.push("-movflags", "+faststart", "-f", "ipod", m4aPath);
      const exitCode = yield* spawner.exitCode(
        ChildProcess.make(executable, args, {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          killSignal: "SIGKILL",
        }),
      );
      if (exitCode !== 0) return Option.none<Uint8Array>();
      const m4a = yield* fs.readFile(m4aPath);
      const wavSize = Number((yield* fs.stat(wavPath)).size);
      // The container alone outweighs a clip of a few milliseconds.
      return hasM4aHeader(m4a) && m4a.byteLength < wavSize ? Option.some(m4a) : Option.none();
    },
    Effect.scoped,
    Effect.timeout("10 seconds"),
    Effect.orElseSucceed(() => Option.none<Uint8Array>()),
  );

  const compress = Effect.fn("VoiceCompressor.compress")(
    function* (wav: Uint8Array) {
      const wavPath = yield* fs.makeTempFileScoped({ suffix: ".wav" });
      yield* fs.writeFile(wavPath, wav);
      return yield* compressFile(wavPath);
    },
    Effect.scoped,
    Effect.orElseSucceed(() => Option.none<Uint8Array>()),
  );

  return { compress, compressFile };
});

/** Audio for a provider: M4A when the host can encode it, else the WAV unchanged. */
export type VoiceUpload = { readonly audioBytes: Uint8Array; readonly mimeType: string };

export const toVoiceUpload = (wav: Uint8Array, m4a: Option.Option<Uint8Array>): VoiceUpload =>
  Option.match(m4a, {
    onNone: () => ({ audioBytes: wav, mimeType: "audio/wav" }),
    onSome: (audioBytes) => ({ audioBytes, mimeType: VOICE_M4A_MIME_TYPE }),
  });

/**
 * Stores a sent recorder WAV in its thread as M4A and gives the attachment that names it, or null
 * to keep the original file. The name carries the duration, which M4A size does not reveal.
 */
export const storeCompressedVoice = Effect.fn("voiceCompression.storeCompressedVoice")(
  function* (input: {
    readonly attachmentsDir: string;
    readonly threadId: string;
    readonly attachment: ChatAttachment;
    readonly wavPath: string;
    /** Receives the file's path before it is written, so cleanup also finds a partial file. */
    readonly onStore: (path: string) => void;
  }) {
    const { attachment } = input;
    const recordedAt = /^recording-(\d{13})\.wav$/.exec(attachment.name)?.[1];
    if (recordedAt === undefined || !isChatVoiceAttachment(attachment)) return null;
    const name = m4aRecordingName(
      "voice.m4a",
      undefined,
      (voiceMessageDuration(attachment) ?? 0) * 1_000,
      Number(recordedAt),
      { voiceM4a: "decode" },
    );
    const id = createAttachmentId(input.threadId, "m4a");
    if (name === null || id === null) return null;

    const { compressFile } = yield* makeVoiceCompressor;
    const m4a = yield* compressFile(input.wavPath);
    if (Option.isNone(m4a)) return null;
    const compressed: ChatAttachment = {
      ...attachment,
      id: ChatAttachmentId.make(id),
      name,
      mimeType: VOICE_M4A_MIME_TYPE,
      sizeBytes: m4a.value.byteLength,
    };
    const path = resolveAttachmentPath({
      attachmentsDir: input.attachmentsDir,
      attachment: compressed,
    });
    if (path === null) return null;
    const fs = yield* FileSystem.FileSystem;
    input.onStore(path);
    return yield* fs.writeFile(path, m4a.value).pipe(
      Effect.as(compressed),
      Effect.orElseSucceed(() => null),
      Effect.uninterruptible,
    );
  },
);

/** Points a message's context at its claimed files, including the new name and type of a compressed recording. */
export function remapClaimedContext(
  context: OrchestrationMessageContext,
  before: ReadonlyArray<ChatAttachment>,
  claimed: ReadonlyArray<ChatAttachment>,
): OrchestrationMessageContext | undefined {
  const remapped = remapComposerContextAttachments(context, before, claimed);
  if (remapped === undefined) return undefined;
  const records = remapped.records.map((record) => {
    if (record.kind !== "file" || !("attachmentId" in record)) return record;
    const file = claimed.find(({ id }) => id === record.attachmentId);
    if (file?.mimeType !== VOICE_M4A_MIME_TYPE) return record;
    return { ...record, name: file.name, mimeType: file.mimeType, sizeBytes: file.sizeBytes };
  });
  return { ...remapped, records };
}
