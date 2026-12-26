import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { SERVER_MODEL_DICTATION_MAX_AUDIO_BYTES } from "@t3tools/contracts/fork/voiceTranscription";
import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS } from "@t3tools/contracts/speech";
import { decodeServerModelDictationRequest } from "@t3tools/shared/fork/voiceTranscription";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { BearerConnectionTarget, type PreparedConnection } from "../connection/model.ts";
import { layerRemoteHttpClient } from "../rpc/http.ts";
import { transcribeServerModelPcm } from "./environment.ts";

const target = new BearerConnectionTarget({
  environmentId: EnvironmentId.make("voice-env"),
  label: "Voice env",
  connectionId: "voice-conn",
});

function makePrepared(voicePcm16: boolean): PreparedConnection {
  return {
    environmentId: target.environmentId,
    label: target.label,
    target,
    httpBaseUrl: "https://voice.example.test",
    socketUrl: "wss://voice.example.test/ws",
    httpAuthorization: { _tag: "Bearer", token: "voice-token" },
    ...(voicePcm16
      ? {
          descriptor: {
            environmentId: target.environmentId,
            label: target.label,
            platform: { os: "linux" as const, arch: "x64" as const },
            serverVersion: "1.0.0",
            capabilities: { repositoryIdentity: true, voicePcm16: true },
          },
        }
      : {}),
  };
}

describe("transcribeServerModelPcm", () => {
  it.effect(
    "splits oversized PCM16 and Float32 audio at a quiet pause into <= 20 MiB WAV uploads",
    () =>
      Effect.gen(function* () {
        const maxSamples = (SERVER_MODEL_DICTATION_MAX_AUDIO_BYTES - 44) / 2;
        const tailSamples = 1_600;
        const pauseStart = maxSamples - 48_000;
        const pauseEnd = pauseStart + 3_200;
        const oversizedPcm16 = new Uint8Array((maxSamples + tailSamples) * 2);
        const pcm16Samples = new Int16Array(oversizedPcm16.buffer);
        pcm16Samples.fill(10_000);
        pcm16Samples.fill(0, pauseStart, pauseEnd);
        pcm16Samples[0] = 111;
        pcm16Samples[pcm16Samples.length - 1] = 222;

        const pcm16Requests: Array<Uint8Array> = [];
        const pcm16Replies = ["First part.", "Second part."];
        const pcm16Result = yield* transcribeServerModelPcm(
          makePrepared(true),
          { s16le: oversizedPcm16 },
          DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          () => true,
        ).pipe(
          Effect.provide(
            layerRemoteHttpClient(async (input, init) => {
              const request = new Request(input, init);
              const decoded = decodeServerModelDictationRequest(
                new Uint8Array(await request.arrayBuffer()),
              );
              expect(decoded.encoding).toBe("pcm16");
              expect(decoded.audio.byteLength % 2).toBe(0);
              expect(44 + decoded.audio.byteLength).toBeLessThanOrEqual(
                SERVER_MODEL_DICTATION_MAX_AUDIO_BYTES,
              );
              const index = pcm16Requests.length;
              pcm16Requests.push(decoded.audio);
              return Response.json({ text: pcm16Replies[index] ?? "" });
            }),
          ),
        );

        expect(pcm16Requests).toHaveLength(2);
        const cutSamples = pcm16Requests[0]!.byteLength / 2;
        expect(cutSamples).toBeGreaterThanOrEqual(pauseStart);
        expect(cutSamples).toBeLessThanOrEqual(pauseEnd);
        expect(pcm16Requests[0]!.byteLength + pcm16Requests[1]!.byteLength).toBe(
          oversizedPcm16.byteLength,
        );
        expect(new Int16Array(pcm16Requests[0]!.slice(0, 2).buffer)[0]).toBe(111);
        expect(new Int16Array(pcm16Requests[1]!.slice(-2).buffer)[0]).toBe(222);
        expect(pcm16Result).toEqual({ text: "First part. Second part." });

        const oversizedFloat32 = new Uint8Array((maxSamples + 4) * 4);
        const float32Requests: Array<number> = [];
        const float32Replies = ["Spoken first.", ""];
        const float32Result = yield* transcribeServerModelPcm(
          makePrepared(false),
          oversizedFloat32,
          DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          () => true,
        ).pipe(
          Effect.provide(
            layerRemoteHttpClient(async (input, init) => {
              const request = new Request(input, init);
              const decoded = decodeServerModelDictationRequest(
                new Uint8Array(await request.arrayBuffer()),
              );
              expect(decoded.encoding).toBe("float32");
              expect(decoded.audio.byteLength % 4).toBe(0);
              expect(44 + decoded.audio.byteLength / 2).toBeLessThanOrEqual(
                SERVER_MODEL_DICTATION_MAX_AUDIO_BYTES,
              );
              const index = float32Requests.length;
              float32Requests.push(decoded.audio.byteLength);
              return Response.json({ text: float32Replies[index] ?? "" });
            }),
          ),
        );

        expect(float32Requests).toHaveLength(2);
        expect(float32Requests[0]! + float32Requests[1]!).toBe(oversizedFloat32.byteLength);
        expect(float32Result).toEqual({ text: "Spoken first." });

        const cjkReplies = ["今天天气很好。", "我们去散步"];
        let cjkIndex = 0;
        const cjkResult = yield* transcribeServerModelPcm(
          makePrepared(true),
          { s16le: oversizedPcm16 },
          DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          () => true,
        ).pipe(
          Effect.provide(
            layerRemoteHttpClient(async () =>
              Response.json({ text: cjkReplies[cjkIndex++] ?? "" }),
            ),
          ),
        );
        expect(cjkResult).toEqual({ text: "今天天气很好。我们去散步" });
      }),
  );

  it.effect("waits past 300s so server retries and teardown can finish", () =>
    Effect.gen(function* () {
      const responseGate = Promise.withResolvers<Response>();
      const started = Promise.withResolvers<void>();
      let aborted = false;

      const fiber = yield* transcribeServerModelPcm(
        makePrepared(true),
        { s16le: new Uint8Array(3_200) },
        DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        () => true,
      ).pipe(
        Effect.provide(
          layerRemoteHttpClient((_input, init) => {
            init?.signal?.addEventListener("abort", () => {
              aborted = true;
            });
            started.resolve();
            return responseGate.promise;
          }),
        ),
        Effect.forkChild,
      );

      yield* Effect.promise(() => started.promise);
      yield* TestClock.adjust("430 seconds");
      expect(aborted).toBe(false);

      responseGate.resolve(Response.json({ text: "Finished on attempt 3" }));
      expect(yield* Fiber.join(fiber)).toEqual({ text: "Finished on attempt 3" });
    }),
  );
});
