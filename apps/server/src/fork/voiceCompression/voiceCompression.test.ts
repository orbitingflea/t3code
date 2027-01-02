import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ChatAttachmentId, type ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { findVoiceDecoder, makeVoiceDecoder } from "@t3tools/shared/m4a";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { createPendingAttachmentId } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import { claimPendingAttachments } from "../../orchestration-v2/AttachmentClaims.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import { makeVoiceCompressor, remapClaimedContext } from "./voiceCompression.ts";

const layerTest = Layer.mergeAll(NodeServices.layer).pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-voice-compression-" })),
  Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
);
const windowsHost = HostProcess.Platform.defaultValue() === "win32";

const tone = encodeSpeechWav(
  Float32Array.from({ length: 48_000 }, (_, i) => 0.4 * Math.sin((2 * Math.PI * 220 * i) / 16_000)),
);

const stageWav = Effect.fn("test.stageWav")(function* (wav: Uint8Array) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const id = createPendingAttachmentId("wav");
  assert.isNotNull(id);
  yield* fs.makeDirectory(attachmentsDir, { recursive: true });
  yield* fs.writeFile(path.join(attachmentsDir, `${id}.wav`), wav);
  const recording: ChatFileAttachment = {
    type: "file",
    id: ChatAttachmentId.make(id!),
    name: "recording-1788000000000.wav",
    mimeType: "audio/wav",
    sizeBytes: wav.byteLength,
  };
  return recording;
});

const stageRecording = () => stageWav(tone);

function makeWav(sampleRate: number, channels: number, pcmBytes: number, extraChunk = false) {
  const extra = extraChunk ? 12 : 0; // "JUNK" + len(4) + 4 zero bytes
  const buf = new ArrayBuffer(44 + extra + pcmBytes);
  const view = new DataView(buf);
  const writeTag = (offset: number, tag: string) => {
    for (let i = 0; i < 4; i++) view.setUint8(offset + i, tag.charCodeAt(i));
  };
  writeTag(0, "RIFF");
  view.setUint32(4, buf.byteLength - 8, true);
  writeTag(8, "WAVE");
  writeTag(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  let offset = 36;
  if (extraChunk) {
    writeTag(offset, "JUNK");
    view.setUint32(offset + 4, 4, true);
    offset += 12;
  }
  writeTag(offset, "data");
  view.setUint32(offset + 4, pcmBytes, true);
  return new Uint8Array(buf);
}

/** An FFmpeg stand-in that writes a file with an MP4 header to its last argument. */
const makeFakeFfmpeg = Effect.fn("test.makeFakeFfmpeg")(function* (exitCode: number) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const node = yield* HostProcess.ExecutablePath;
  const executable = path.join(yield* fs.makeTempDirectoryScoped(), "fake-ffmpeg");
  const script = [
    "#!/bin/sh",
    `exec "${node}" -e '`,
    'const fs = require("node:fs");',
    'fs.writeFileSync(process.argv.at(-1), Buffer.from("\\0\\0\\0\\x14ftypM4A audio", "latin1"));',
    `process.exit(${exitCode});`,
    `' -- "$@"`,
  ].join("\n");
  yield* fs.writeFileString(executable, script);
  yield* fs.chmod(executable, 0o755);
  return executable;
});

const claimWith = (recording: ChatFileAttachment, ffmpeg: string | undefined) =>
  claimPendingAttachments({ threadId: "thread-voice", attachments: [recording] }).pipe(
    Effect.provideService(SpawnExecutableResolution, async () => ffmpeg),
  );

describe("voice compression", () => {
  it.live.skipIf(windowsHost)("stores a sent recording as M4A and keeps its duration", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const recording = yield* stageRecording();
      const claimed = yield* claimWith(recording, yield* makeFakeFfmpeg(0));

      const [stored] = claimed.attachments;
      assert.strictEqual(stored?.name, "recording-1788000000000-3000ms.m4a");
      assert.strictEqual(stored?.mimeType, "audio/mp4");
      assert.strictEqual(claimed.claimedPaths.length, 1);
      assert.isTrue(claimed.claimedPaths[0]!.endsWith(`${stored?.id}.m4a`));
      assert.strictEqual(
        (yield* fs.readFile(claimed.claimedPaths[0]!)).byteLength,
        stored?.sizeBytes,
      );

      const { type: _, id, ...file } = recording;
      const base = { version: 1 as const, contextId: ComposerContextId.make("file-1") };
      const record = {
        ...base,
        kind: "file" as const,
        label: file.name,
        attachmentId: id,
        ...file,
      };
      const context = remapClaimedContext(
        { version: 1, records: [record] },
        [recording],
        claimed.attachments,
      );
      assert.deepStrictEqual(context?.records, [
        {
          ...record,
          attachmentId: stored!.id,
          name: stored!.name,
          mimeType: "audio/mp4",
          sizeBytes: stored!.sizeBytes,
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live.skipIf(windowsHost)("keeps the WAV when FFmpeg is missing or fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const recording = yield* stageRecording();
      for (const ffmpeg of [undefined, yield* makeFakeFfmpeg(1)]) {
        const claimed = yield* claimWith(recording, ffmpeg);
        assert.deepStrictEqual(claimed.attachments, [
          { ...recording, id: claimed.attachments[0]!.id },
        ]);
        assert.deepStrictEqual(
          new Uint8Array(yield* fs.readFile(claimed.claimedPaths[0]!)),
          new Uint8Array(tone),
        );
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live.skipIf(windowsHost)(
    "keeps non-recorder WAVs unchanged instead of mislabeling duration",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const ffmpeg = yield* makeFakeFfmpeg(0);
        for (const wav of [
          makeWav(8_000, 1, 32_000),
          makeWav(48_000, 2, 32_000),
          makeWav(16_000, 1, 32_000, true),
        ]) {
          const recording = yield* stageWav(wav);
          const claimed = yield* claimWith(recording, ffmpeg);
          assert.deepStrictEqual(claimed.attachments, [
            { ...recording, id: claimed.attachments[0]!.id },
          ]);
          assert.strictEqual(claimed.claimedPaths.length, 1);
          assert.isTrue(claimed.claimedPaths[0]!.endsWith(".wav"));
          assert.deepStrictEqual(new Uint8Array(yield* fs.readFile(claimed.claimedPaths[0]!)), wav);
        }
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live.skipIf(windowsHost)("removes partial M4A output when the M4A write fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const recording = yield* stageRecording();
      const ffmpeg = yield* makeFakeFfmpeg(0);
      const failingFs = FileSystem.makeNoop({
        ...fs,
        writeFile: (filePath, data, options) =>
          filePath.startsWith(attachmentsDir) && filePath.endsWith(".m4a")
            ? fs.writeFile(filePath, data.subarray(0, 8), options).pipe(
                Effect.andThen(
                  Effect.fail(
                    PlatformError.systemError({
                      _tag: "Unknown",
                      module: "FileSystem",
                      method: "writeFile",
                      pathOrDescriptor: filePath,
                      description: "ENOSPC",
                    }),
                  ),
                ),
              )
            : fs.writeFile(filePath, data, options),
      });
      const claimed = yield* claimWith(recording, ffmpeg).pipe(
        Effect.provideService(FileSystem.FileSystem, failingFs),
      );

      assert.deepStrictEqual(claimed.attachments, [
        { ...recording, id: claimed.attachments[0]!.id },
      ]);
      assert.strictEqual(claimed.claimedPaths.length, 1);
      assert.isTrue(claimed.claimedPaths[0]!.endsWith(".wav"));
      const files = yield* fs.readDirectory(attachmentsDir);
      assert.deepStrictEqual(
        files.filter((file) => file.endsWith(".m4a")),
        [],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("round-trips a recording through the host's FFmpeg", (context) =>
    Effect.gen(function* () {
      const ffmpeg = yield* findVoiceDecoder;
      if (ffmpeg === undefined) return context.skip();
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const checks = [
        ["encoder=aac", /^Encoder aac\b/m],
        ["muxer=ipod", /^Muxer ipod\b/m],
        ["decoder=aac", /^Decoder aac\b/m],
        ["demuxer=mov", /^Demuxer [^\n]*\bmov\b/m],
      ] as const;
      for (const [query, pattern] of checks) {
        const output = yield* spawner
          .string(
            ChildProcess.make(ffmpeg, ["-hide_banner", "-h", query], {
              stdin: "ignore",
              stderr: "ignore",
            }),
          )
          .pipe(Effect.orElseSucceed(() => ""));
        if (!pattern.test(output)) return context.skip();
      }
      const { compress } = yield* makeVoiceCompressor;
      const decode = yield* makeVoiceDecoder;
      const m4a = Option.getOrThrow(yield* compress(tone));
      assert.isBelow(m4a.byteLength, tone.byteLength / 5);
      const pcm = Option.getOrThrow(yield* decode(m4a, tone.byteLength * 2));
      assert.approximately(pcm.byteLength / 32_000, 3, 0.15);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
