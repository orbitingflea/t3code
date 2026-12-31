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

const stageRecording = Effect.fn("test.stageRecording")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const id = createPendingAttachmentId("wav");
  assert.isNotNull(id);
  yield* fs.makeDirectory(attachmentsDir, { recursive: true });
  yield* fs.writeFile(path.join(attachmentsDir, `${id}.wav`), tone);
  const recording: ChatFileAttachment = {
    type: "file",
    id: ChatAttachmentId.make(id!),
    name: "recording-1788000000000.wav",
    mimeType: "audio/wav",
    sizeBytes: tone.byteLength,
  };
  return recording;
});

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

  it.live("round-trips a recording through the host's FFmpeg", (context) =>
    Effect.gen(function* () {
      if ((yield* findVoiceDecoder) === undefined) return context.skip();
      const { compress } = yield* makeVoiceCompressor;
      const decode = yield* makeVoiceDecoder;
      const m4a = Option.getOrThrow(yield* compress(tone));
      assert.isBelow(m4a.byteLength, tone.byteLength / 5);
      const pcm = Option.getOrThrow(yield* decode(m4a, tone.byteLength * 2));
      assert.approximately(pcm.byteLength / 32_000, 3, 0.15);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
