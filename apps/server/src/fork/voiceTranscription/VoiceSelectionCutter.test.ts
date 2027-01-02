import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import type { LiveVoiceContextPayload } from "@t3tools/contracts/fork/voiceTurnEndpoint";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import { createLiveVoiceContextRecord } from "@t3tools/shared/fork/liveVoicePrompt";
import { encodeSpeechPcm16, encodeSpeechWav } from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { createPendingAttachmentId, resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import { readPcm16Wav } from "../pcm16Wav.ts";
import * as VoiceSelectionCutter from "./VoiceSelectionCutter.ts";

const SECOND = 16_000;

/** One second for each letter: speech or silence. */
function speech(pattern: string): Float32Array {
  const samples = new Float32Array(pattern.length * SECOND);
  for (const [index, kind] of [...pattern].entries()) {
    if (kind !== "s") continue;
    for (let at = 0; at < SECOND; at += 1) {
      samples[index * SECOND + at] = 0.3 * Math.sin(at / 5);
    }
  }
  return samples;
}

function split(pattern: string, timesMs: ReadonlyArray<number>) {
  const s16le = encodeSpeechPcm16(speech(pattern));
  const result = VoiceSelectionCutter.splitAtSelections(s16le, timesMs);
  if (result === null) return null;
  assert.deepStrictEqual(Buffer.concat(result.pieces), Buffer.from(s16le));
  return {
    seconds: result.pieces.map((piece) => piece.byteLength / 2 / SECOND),
    before: result.before,
  };
}

it("splits speech at selections, keeping every sample and no piece without speech", () => {
  assert.deepStrictEqual(split("ssss", [-300, 1_000, 3_000]), {
    seconds: [1, 2, 1],
    before: [0, 1, 2],
  });
  // Both selections fall in one pause, so they share a split.
  assert.deepStrictEqual(split("s--s", [1_200, 2_500]), { seconds: [1.2, 2.8], before: [1, 1] });
  // Nothing is said after the last selection.
  assert.deepStrictEqual(split("ss-", [1_000, 2_500]), { seconds: [1, 2], before: [1, 2] });
  assert.isNull(split("-ss", [500]));
  assert.isNull(split("ss-", [2_500]));
});

it.effect("gives an agent its recording in pieces, and a fast agent the whole one", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const cutter = yield* VoiceSelectionCutter.VoiceSelectionCutter;
    const recording = {
      type: "file" as const,
      id: ChatAttachmentId.make(createPendingAttachmentId("wav")),
      name: "voice-recording.wav",
      mimeType: "audio/wav",
      sizeBytes: 1,
    };
    yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
    const path = resolveAttachmentPath({ attachmentsDir, attachment: recording })!;
    const original = encodeSpeechWav(speech("ss"));
    yield* fileSystem.writeFile(path, original);
    const message = (payload: LiveVoiceContextPayload) =>
      ({
        attachments: [recording],
        context: { version: 1, records: [{ ...createLiveVoiceContextRecord(), payload }] },
      }) as unknown as OrchestrationV2ConversationMessage;
    const selections = [{ atMs: 1_000, text: "x" }];

    const cut = Option.getOrThrow(yield* cutter.cut(message({ selections })));
    assert.deepStrictEqual(cut.audioPieces, { count: 2, before: [1] });
    assert.deepStrictEqual(
      cut.message.attachments.map((attachment) => attachment.type === "file" && attachment.name),
      ["recording-part-1.wav", "recording-part-2.wav"],
    );
    for (const attachment of cut.message.attachments) {
      const piece = readPcm16Wav(
        yield* fileSystem.readFile(resolveAttachmentPath({ attachmentsDir, attachment })!),
      );
      assert.strictEqual(piece.ok && piece.s16le.byteLength, SECOND * 2);
    }
    assert.deepStrictEqual(yield* fileSystem.readFile(path), new Uint8Array(original));

    for (const whole of [
      message({ selections, duplex: { track: "fast" } }),
      message({ selections: [{ atMs: -200, text: "x" }] }),
      message({ selectedText: "legacy selection" }),
      message({}),
    ]) {
      assert.isTrue(Option.isNone(yield* cutter.cut(whole)));
    }
  }).pipe(
    Effect.provide(
      VoiceSelectionCutter.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest("/tmp", { prefix: "t3-voice-cutter-" })),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("skips oversized attachments before reading them into memory", () =>
  Effect.gen(function* () {
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const recording = {
      type: "file" as const,
      id: ChatAttachmentId.make(createPendingAttachmentId("wav")),
      name: "huge.wav",
      mimeType: "audio/wav",
      sizeBytes: 128 * 1024 * 1024,
    };
    const path = resolveAttachmentPath({ attachmentsDir, attachment: recording })!;
    let readCalled = false;
    const baseFs = yield* FileSystem.FileSystem;
    const fakeFs = FileSystem.makeNoop({
      ...baseFs,
      stat: (target) =>
        target === path
          ? Effect.succeed({ size: BigInt(128 * 1024 * 1024) } as FileSystem.File.Info)
          : baseFs.stat(target),
      readFile: (target) => {
        if (target === path) readCalled = true;
        return baseFs.readFile(target);
      },
    });
    const cutter = yield* VoiceSelectionCutter.VoiceSelectionCutter.pipe(
      Effect.provide(
        VoiceSelectionCutter.layer.pipe(
          Layer.provideMerge(Layer.succeed(FileSystem.FileSystem, fakeFs)),
        ),
      ),
    );
    const message = {
      attachments: [recording],
      context: {
        version: 1,
        records: [
          {
            ...createLiveVoiceContextRecord(),
            payload: { selections: [{ atMs: 1_000, text: "x" }] },
          },
        ],
      },
    } as unknown as OrchestrationV2ConversationMessage;

    assert.isTrue(Option.isNone(yield* cutter.cut(message)));
    assert.isFalse(readCalled);
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest("/tmp", { prefix: "t3-voice-cutter-size-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);
