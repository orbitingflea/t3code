import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  DEFAULT_READ_ALOUD_SPEED,
  GOOGLE_CHIRP_TTS_MODEL_ID,
  OPENAI_REALTIME_TTS_DEFAULT_MODEL,
  OPENAI_REALTIME_TTS_FLAGSHIP_MODEL,
} from "@t3tools/contracts/fork/cloudSpeechSynthesis";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { describe, expect, vi } from "vite-plus/test";
import * as SecretResolverLayer from "../../secrets/SecretResolver.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as CloudSpeech from "../../speech/CloudSpeech.ts";
import {
  encodeGrpcFrame,
  GoogleChirpStreamingTransport,
  type GoogleChirpStreamCall,
  type GoogleChirpStreamEnd,
  type GoogleChirpStreamHandle,
} from "./googleChirpGrpc.ts";
import { resolveGoogleChirpVoice } from "./googleChirpTts.ts";
import {
  OpenAiRealtimeWebSocketFactory,
  type OpenAiRealtimeSocketLike,
} from "./openAiRealtimeTts.ts";

class FakeRealtimeSocket implements OpenAiRealtimeSocketLike {
  readyState = 0;
  readonly sent: Array<Record<string, unknown>> = [];
  closed = false;
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();

  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close() {
    this.closed = true;
    this.readyState = 3;
  }

  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
  addEventListener(
    type: "close",
    listener: (event: { readonly code?: number; readonly reason?: string }) => void,
  ): void;
  addEventListener(type: string, listener: (event: never) => void): void {
    const existing = this.listeners.get(type) ?? [];
    existing.push(listener as (event: unknown) => void);
    this.listeners.set(type, existing);
  }

  emit(type: string, event?: unknown) {
    if (type === "open") this.readyState = 1;
    if (type === "close") this.readyState = 3;
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

function makeFakeSpawner(
  handler: (args: ReadonlyArray<string>) => { readonly stdout: string; readonly exitCode?: number },
) {
  return ChildProcessSpawner.make((command) => {
    const args = command._tag === "StandardCommand" ? command.args.map(String) : [];
    const { stdout, exitCode = 0 } = handler(args);
    const bytes = new TextEncoder().encode(stdout);
    const code = ChildProcessSpawner.ExitCode(exitCode);
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(4242),
        exitCode: Effect.succeed(code),
        exitStatus: Effect.succeed({ _tag: "Exited" as const, code }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(bytes),
        stderr: Stream.empty,
        all: Stream.make(bytes),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
}

function mp3SampleRate(bytes: Uint8Array) {
  expect(bytes[0]).toBe(0xff);
  const rates = { 0: [11025, 12000, 8000], 2: [22050, 24000, 16000], 3: [44100, 48000, 32000] };
  return rates[((bytes[1]! >> 3) & 3) as 0 | 2 | 3][(bytes[2]! >> 2) & 3];
}

describe("resolveGoogleChirpVoice", () => {
  it("preserves explicit full Chirp 3 HD voice names", () => {
    expect(resolveGoogleChirpVoice("cmn-CN-Chirp3-HD-Aoede", "auto", "Hello")).toEqual({
      languageCode: "cmn-CN",
      name: "cmn-CN-Chirp3-HD-Aoede",
    });
    expect(resolveGoogleChirpVoice("en-GB-Chirp3-HD-Charon", "zh", "你好")).toEqual({
      languageCode: "en-GB",
      name: "en-GB-Chirp3-HD-Charon",
    });
  });

  it("resolves short speaker names using explicit language or text script detection", () => {
    expect(resolveGoogleChirpVoice("Aoede", "zh", "Hello")).toEqual({
      languageCode: "cmn-CN",
      name: "cmn-CN-Chirp3-HD-Aoede",
    });
    expect(resolveGoogleChirpVoice("Algenib", "auto", "今日は晴れです")).toEqual({
      languageCode: "ja-JP",
      name: "ja-JP-Chirp3-HD-Algenib",
    });
    expect(resolveGoogleChirpVoice("Algenib", "he", "Shalom")).toEqual({
      languageCode: "he-IL",
      name: "he-IL-Chirp3-HD-Algenib",
    });
    expect(resolveGoogleChirpVoice("Algenib", "nb", "Hei")).toEqual({
      languageCode: "nb-NO",
      name: "nb-NO-Chirp3-HD-Algenib",
    });
    expect(resolveGoogleChirpVoice("", "auto", "你好，测试 T3 Code")).toEqual({
      languageCode: "cmn-CN",
      name: "cmn-CN-Chirp3-HD-Algenib",
    });
    expect(resolveGoogleChirpVoice("Charon", "auto", "Hello from T3 Code")).toEqual({
      languageCode: "en-US",
      name: "en-US-Chirp3-HD-Charon",
    });
  });
});

it.effect(
  "synthesizes OpenAI Realtime speech with selectable model, voice, speed, and disk key fallback",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-openai-tts-" });
      const keyDir = path.join(tempHome, ".config", "openai");
      yield* fs.makeDirectory(keyDir, { recursive: true });
      yield* fs.writeFileString(path.join(keyDir, "api-key"), "sk-file-fallback-key\n");

      const opened: Array<{
        url: string;
        protocols: ReadonlyArray<string>;
        socket: FakeRealtimeSocket;
      }> = [];
      const socketFactory = (url: string, protocols: ReadonlyArray<string>) => {
        const socket = new FakeRealtimeSocket();
        opened.push({ url, protocols, socket });
        queueMicrotask(() => {
          socket.emit("open");
          const pcm = new Int16Array(2400);
          for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(Math.sin(i / 8) * 12000);
          socket.emit("message", {
            data: JSON.stringify({
              type: "response.output_audio.delta",
              delta: Buffer.from(pcm.buffer).toString("base64"),
            }),
          });
          socket.emit("message", {
            data: JSON.stringify({ type: "response.done", response: { status: "completed" } }),
          });
        });
        return socket;
      };

      const cloudLayer = CloudSpeech.layer.pipe(
        Layer.provide(SecretResolverLayer.layer),
        Layer.provide(NodeCrypto.layerSecureRandom),
        Layer.provide(NodeServices.layer),
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
        Layer.provide(Layer.succeed(OpenAiRealtimeWebSocketFactory, socketFactory)),
      );

      yield* Effect.gen(function* () {
        const service = yield* CloudSpeech.CloudSpeech;

        // Host key file enables openai-realtime without affecting dictation configured().openai.
        expect((yield* service.configured()).openai).toBe(false);
        const catalog = yield* service.synthesisModels("openai-realtime");
        expect(catalog).toMatchObject({
          defaultModel: OPENAI_REALTIME_TTS_DEFAULT_MODEL,
          apiKeyProvider: "openai",
          hostAuthAvailable: true,
          supportsModelSelection: true,
          supportsVoiceSelection: true,
          speedAppliedByProvider: true,
        });
        expect(catalog.models.map((m) => m.id)).toEqual([
          OPENAI_REALTIME_TTS_DEFAULT_MODEL,
          OPENAI_REALTIME_TTS_FLAGSHIP_MODEL,
        ]);

        // Deprecated /v1/audio/speech models are rejected.
        const rejected = yield* Effect.flip(
          Stream.runDrain(
            service.stream("openai-realtime", {
              text: "Hello",
              model: "gpt-4o-mini-tts",
              voice: "marin",
              speed: DEFAULT_READ_ALOUD_SPEED,
              language: "auto",
            }),
          ),
        );
        expect(rejected).toMatchObject({
          provider: "openai-realtime",
          reason: "model-unavailable",
        });
        expect(opened).toHaveLength(0);

        // Stream with flagship model, cedar voice, and 1.35x speed using host key file.
        const parts = yield* Stream.runCollect(
          service.stream("openai-realtime", {
            text: "你好，T3 Code。",
            model: OPENAI_REALTIME_TTS_FLAGSHIP_MODEL,
            voice: "cedar",
            speed: DEFAULT_READ_ALOUD_SPEED,
            language: "zh",
          }),
        );
        const mp3Bytes = Uint8Array.from(
          parts.flatMap((part) => (part instanceof Uint8Array ? [...part] : [])),
        );
        const pcmParts = parts.filter((part) => !(part instanceof Uint8Array) && "pcm" in part);
        expect(mp3Bytes.length).toBeGreaterThan(0);
        expect(mp3SampleRate(mp3Bytes)).toBe(24_000);
        expect(pcmParts.length).toBeGreaterThan(0);

        expect(opened).toHaveLength(1);
        expect(opened[0]!.url).toBe(
          `wss://api.openai.com/v1/realtime?model=${OPENAI_REALTIME_TTS_FLAGSHIP_MODEL}`,
        );
        expect(opened[0]!.protocols).toEqual([
          "realtime",
          "openai-insecure-api-key.sk-file-fallback-key",
        ]);
        expect(opened[0]!.socket.sent[0]).toMatchObject({
          type: "session.update",
          session: {
            type: "realtime",
            output_modalities: ["audio"],
            audio: {
              output: {
                voice: "cedar",
                speed: 1.35,
                format: { type: "audio/pcm", rate: 24_000 },
              },
            },
          },
        });
        expect(opened[0]!.socket.sent[1]).toMatchObject({
          type: "conversation.item.create",
          item: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "你好，T3 Code。" }],
          },
        });
        expect(opened[0]!.socket.sent[2]).toEqual({ type: "response.create" });
        expect(opened[0]!.socket.closed).toBe(true);

        // Explicit Settings key takes precedence over host key file.
        yield* service.setKey("openai", Redacted.make("sk-settings-override"));
        const catalogWithSettings = yield* service.synthesisModels("openai-realtime");
        expect(catalogWithSettings.apiKeyProvider).toBe("openai");
        yield* Stream.runDrain(
          service.stream("openai-realtime", {
            text: "Test override.",
            model: "",
            voice: "",
            speed: 1.35,
            language: "en",
          }),
        );
        expect(opened[1]!.url).toBe(
          `wss://api.openai.com/v1/realtime?model=${OPENAI_REALTIME_TTS_DEFAULT_MODEL}`,
        );
        expect(opened[1]!.protocols).toEqual([
          "realtime",
          "openai-insecure-api-key.sk-settings-override",
        ]);
        expect(opened[1]!.socket.sent[0]).toMatchObject({
          session: { audio: { output: { voice: "marin", speed: 1.35 } } },
        });
      }).pipe(
        Effect.provide(cloudLayer),
        Effect.provideService(HostProcess.HomeDirectory, tempHome),
        Effect.provideService(HostProcess.Environment, {}),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("closes the OpenAI Realtime WebSocket immediately when playback stops early", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const emptyHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-openai-cancel-" });
    let activeSocket: FakeRealtimeSocket | undefined;
    const socketFactory = () => {
      const socket = new FakeRealtimeSocket();
      activeSocket = socket;
      queueMicrotask(() => {
        socket.emit("open");
        const pcm = new Int16Array(2400);
        socket.emit("message", {
          data: JSON.stringify({
            type: "response.output_audio.delta",
            delta: Buffer.from(pcm.buffer).toString("base64"),
          }),
        });
      });
      return socket;
    };

    const cloudLayer = CloudSpeech.layer.pipe(
      Layer.provide(SecretResolverLayer.layer),
      Layer.provide(NodeCrypto.layerSecureRandom),
      Layer.provide(NodeServices.layer),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
      Layer.provide(Layer.succeed(OpenAiRealtimeWebSocketFactory, socketFactory)),
    );

    yield* Effect.gen(function* () {
      const service = yield* CloudSpeech.CloudSpeech;
      yield* service.setKey("openai", Redacted.make("sk-barge-in"));
      const first = yield* service
        .stream("openai-realtime", {
          text: "Interrupt me mid-stream.",
          model: "",
          voice: "",
          speed: 1.35,
          language: "en",
        })
        .pipe(Stream.take(1), Stream.runCollect);
      expect(first.length).toBe(1);
      expect(activeSocket?.closed).toBe(true);
    }).pipe(
      Effect.provide(cloudLayer),
      Effect.provideService(HostProcess.HomeDirectory, emptyHome),
      Effect.provideService(HostProcess.Environment, {}),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("maps OpenAI Realtime missing keys and API errors to typed SpeechSynthesisError", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const emptyHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-openai-empty-" });
    let nextEvent: Record<string, unknown> = {
      type: "error",
      error: { code: "rate_limit_exceeded", message: "Too many requests" },
    };
    const socketFactory = () => {
      const socket = new FakeRealtimeSocket();
      queueMicrotask(() => {
        socket.emit("open");
        socket.emit("message", { data: JSON.stringify(nextEvent) });
      });
      return socket;
    };

    const cloudLayer = CloudSpeech.layer.pipe(
      Layer.provide(SecretResolverLayer.layer),
      Layer.provide(NodeCrypto.layerSecureRandom),
      Layer.provide(NodeServices.layer),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
      Layer.provide(Layer.succeed(OpenAiRealtimeWebSocketFactory, socketFactory)),
    );

    yield* Effect.gen(function* () {
      const service = yield* CloudSpeech.CloudSpeech;
      const missing = yield* Effect.flip(
        Stream.runDrain(
          service.stream("openai-realtime", {
            text: "Hello",
            model: "",
            voice: "",
            speed: 1.35,
            language: "en",
          }),
        ),
      );
      expect(missing).toMatchObject({ provider: "openai-realtime", reason: "missing-key" });

      yield* service.setKey("openai", Redacted.make("sk-test-key"));
      const rateLimited = yield* Effect.flip(
        Stream.runDrain(
          service.stream("openai-realtime", {
            text: "Hello",
            model: "",
            voice: "",
            speed: 1.35,
            language: "en",
          }),
        ),
      );
      expect(rateLimited).toMatchObject({ provider: "openai-realtime", reason: "rate-limit" });

      nextEvent = {
        type: "response.done",
        response: {
          status: "failed",
          status_details: { error: { code: "invalid_api_key", type: "authentication_error" } },
        },
      };
      const rejected = yield* Effect.flip(
        Stream.runDrain(
          service.stream("openai-realtime", {
            text: "Hello",
            model: "",
            voice: "",
            speed: 1.35,
            language: "en",
          }),
        ),
      );
      expect(rejected).toMatchObject({ provider: "openai-realtime", reason: "rejected-key" });

      nextEvent = {
        type: "response.done",
        response: { status: "incomplete" },
      };
      const incomplete = yield* Effect.flip(
        Stream.runDrain(
          service.stream("openai-realtime", {
            text: "Hello",
            model: "",
            voice: "",
            speed: 1.35,
            language: "en",
          }),
        ),
      );
      expect(incomplete).toMatchObject({ provider: "openai-realtime", reason: "unavailable" });

      yield* service.setKey("openai", Redacted.make("sk-bad,key/slash"));
      const invalidToken = yield* Effect.flip(
        Stream.runDrain(
          service.stream("openai-realtime", {
            text: "Hello",
            model: "",
            voice: "",
            speed: 1.35,
            language: "en",
          }),
        ),
      );
      expect(invalidToken).toMatchObject({ provider: "openai-realtime", reason: "rejected-key" });
    }).pipe(
      Effect.provide(cloudLayer),
      Effect.provideService(HostProcess.HomeDirectory, emptyHome),
      Effect.provideService(HostProcess.Environment, {}),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

function encodeAudioResponseFrame(pcmBytes: Uint8Array): Uint8Array {
  const lenBytes: number[] = [];
  let len = pcmBytes.byteLength;
  while (len >= 0x80) {
    lenBytes.push((len & 0x7f) | 0x80);
    len >>>= 7;
  }
  lenBytes.push(len);
  const payload = new Uint8Array(1 + lenBytes.length + pcmBytes.byteLength);
  payload[0] = (1 << 3) | 2;
  payload.set(lenBytes, 1);
  payload.set(pcmBytes, 1 + lenBytes.length);
  return encodeGrpcFrame(payload);
}

it.effect(
  "lists and streams Google Cloud Chirp 3 HD via gRPC StreamingSynthesize and rejects non-Chirp models",
  () =>
    Effect.gen(function* () {
      const pcmSamples = new Int16Array(2400);
      for (let i = 0; i < pcmSamples.length; i++) {
        pcmSamples[i] = Math.round(Math.sin(i / 8) * 12000);
      }
      const pcmPayload = new Uint8Array(pcmSamples.buffer);
      const half = Math.floor(pcmPayload.byteLength / 2);
      const chunkA = encodeAudioResponseFrame(pcmPayload.subarray(0, half));
      const chunkB = encodeAudioResponseFrame(pcmPayload.subarray(half));

      const upstream = vi.fn<typeof fetch>(async (url) => {
        if (String(url).endsWith("/v1/voices")) {
          return Response.json({
            voices: [
              { name: "cmn-CN-Chirp3-HD-Aoede", languageCodes: ["cmn-CN"], ssmlGender: "FEMALE" },
              { name: "cmn-CN-Chirp3-HD-Algenib", languageCodes: ["cmn-CN"], ssmlGender: "MALE" },
              { name: "en-US-Chirp3-HD-Algenib", languageCodes: ["en-US"], ssmlGender: "MALE" },
              { name: "en-US-Standard-A", languageCodes: ["en-US"], ssmlGender: "MALE" },
            ],
          });
        }
        return new Response("unexpected REST synthesis call", { status: 500 });
      });

      const grpcCalls: GoogleChirpStreamCall[] = [];
      let nextStatus: GoogleChirpStreamEnd = { httpStatus: 200, grpcStatus: "0" };
      const streamingTransport = (call: GoogleChirpStreamCall): GoogleChirpStreamHandle => {
        grpcCalls.push(call);
        const status = nextStatus;
        nextStatus = { httpStatus: 200, grpcStatus: "0" };
        let onData: ((chunk: Uint8Array) => void) | undefined;
        let onEnd: ((end: GoogleChirpStreamEnd) => void) | undefined;
        let closed = false;
        queueMicrotask(() => {
          if (closed) return;
          if (status.grpcStatus === "0") {
            onData?.(chunkA.subarray(0, 7));
            onData?.(chunkA.subarray(7));
            onData?.(chunkB);
          }
          onEnd?.(status);
        });
        return {
          onData: (listener) => {
            onData = listener;
          },
          onEnd: (listener) => {
            onEnd = listener;
          },
          onError: () => {},
          close: () => {
            closed = true;
          },
        };
      };

      const gcloudCalls: Array<ReadonlyArray<string>> = [];
      let tokenSeq = 0;
      const spawner = makeFakeSpawner((args) => {
        gcloudCalls.push(args);
        if (args[0] === "auth") return { stdout: `ya29.fake-gcloud-token-${++tokenSeq}\n` };
        if (args[0] === "config") return { stdout: "demo-gcp-project\n" };
        return { stdout: "", exitCode: 1 };
      });

      const cloudLayer = CloudSpeech.layer.pipe(
        Layer.provide(SecretResolverLayer.layer),
        Layer.provide(NodeCrypto.layerSecureRandom),
        Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
        Layer.provide(NodeServices.layer),
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
      );

      yield* Effect.gen(function* () {
        const service = yield* CloudSpeech.CloudSpeech;

        const catalog = yield* service.synthesisModels("google-chirp");
        expect(catalog).toMatchObject({
          defaultModel: GOOGLE_CHIRP_TTS_MODEL_ID,
          apiKeyProvider: null,
          hostAuthAvailable: true,
          supportsModelSelection: true,
          supportsVoiceSelection: true,
          speedAppliedByProvider: true,
          models: [
            {
              id: GOOGLE_CHIRP_TTS_MODEL_ID,
              name: "Chirp 3 HD",
              voices: ["Algenib", "Aoede"],
              voiceNames: { Algenib: "Algenib (Male)", Aoede: "Aoede (Female)" },
              languages: ["en", "zh"],
            },
          ],
        });

        // Paid Gemini TTS models are strictly rejected.
        const invalidModel = yield* Effect.flip(
          Stream.runDrain(
            service.stream("google-chirp", {
              text: "Hello",
              model: "gemini-2.5-flash-tts",
              voice: "Aoede",
              speed: 1.35,
              language: "en",
            }),
          ),
        );
        expect(invalidModel).toMatchObject({
          provider: "google-chirp",
          reason: "model-unavailable",
        });

        const parts = yield* Stream.runCollect(
          service.stream("google-chirp", {
            text: "你好，这是 Chirp 3 HD 实测。",
            model: GOOGLE_CHIRP_TTS_MODEL_ID,
            voice: "Aoede",
            speed: 1.35,
            language: "auto",
          }),
        );
        const audio = Uint8Array.from(
          parts.flatMap((part) => (part instanceof Uint8Array ? [...part] : [])),
        );
        const pcmParts = parts.filter((part) => !(part instanceof Uint8Array) && "pcm" in part);
        expect(audio.byteLength).toBeGreaterThan(0);
        expect(mp3SampleRate(audio)).toBe(24_000);
        expect(pcmParts.length).toBeGreaterThanOrEqual(2);

        expect(grpcCalls).toHaveLength(1);
        const firstCall = grpcCalls[0]!;
        expect(firstCall.path).toBe(
          "/google.cloud.texttospeech.v1.TextToSpeech/StreamingSynthesize",
        );
        expect(firstCall.headers["content-type"]).toBe("application/grpc");
        expect(firstCall.headers["authorization"]).toBe("Bearer ya29.fake-gcloud-token-1");
        expect(firstCall.headers["x-goog-user-project"]).toBe("demo-gcp-project");
        expect(firstCall.frames).toHaveLength(2);
        expect(new TextDecoder().decode(firstCall.frames[0])).toContain("cmn-CN-Chirp3-HD-Aoede");
        expect(new TextDecoder().decode(firstCall.frames[1])).toContain(
          "你好，这是 Chirp 3 HD 实测。",
        );

        expect(gcloudCalls.filter((args) => args[0] === "auth")).toHaveLength(1);

        nextStatus = {
          httpStatus: 200,
          grpcStatus: "16",
          grpcMessage: "Request had invalid authentication credentials.",
        };
        const unauthorized = yield* Effect.flip(
          Stream.runDrain(
            service.stream("google-chirp", {
              text: "Refresh me",
              model: "",
              voice: "",
              speed: 1.35,
              language: "en",
            }),
          ),
        );
        expect(unauthorized).toMatchObject({ provider: "google-chirp", reason: "rejected-key" });

        yield* Stream.runDrain(
          service.stream("google-chirp", {
            text: "After refresh",
            model: "",
            voice: "",
            speed: 1.35,
            language: "en",
          }),
        );
        expect(gcloudCalls.filter((args) => args[0] === "auth")).toHaveLength(2);
        expect(grpcCalls.at(-1)!.headers["authorization"]).toBe("Bearer ya29.fake-gcloud-token-2");
      }).pipe(
        Effect.provide(cloudLayer),
        Effect.provideService(FetchHttpClient.Fetch, upstream),
        Effect.provideService(GoogleChirpStreamingTransport, streamingTransport),
        Effect.provideService(HostProcess.Environment, {}),
      );
    }),
);

it.effect("supports GOOGLE_CLOUD_TTS_API_KEY and reports missing-key when unauthenticated", () =>
  Effect.gen(function* () {
    const pcmPayload = new Uint8Array(new Int16Array(1200).buffer);
    const frame = encodeAudioResponseFrame(pcmPayload);
    const upstream = vi.fn<typeof fetch>(async () => Response.json({ voices: [] }));
    const failingSpawner = makeFakeSpawner(() => ({ stdout: "", exitCode: 1 }));
    const grpcCalls: GoogleChirpStreamCall[] = [];
    const streamingTransport = (call: GoogleChirpStreamCall): GoogleChirpStreamHandle => {
      grpcCalls.push(call);
      let onData: ((chunk: Uint8Array) => void) | undefined;
      let onEnd: ((end: GoogleChirpStreamEnd) => void) | undefined;
      queueMicrotask(() => {
        onData?.(frame);
        onEnd?.({ httpStatus: 200, grpcStatus: "0" });
      });
      return {
        onData: (listener) => {
          onData = listener;
        },
        onEnd: (listener) => {
          onEnd = listener;
        },
        onError: () => {},
        close: () => {},
      };
    };

    const unauthLayer = CloudSpeech.layer.pipe(
      Layer.provide(SecretResolverLayer.layer),
      Layer.provide(NodeCrypto.layerSecureRandom),
      Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, failingSpawner)),
      Layer.provide(NodeServices.layer),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
    );
    yield* Effect.gen(function* () {
      const service = yield* CloudSpeech.CloudSpeech;
      const catalog = yield* service.synthesisModels("google-chirp");
      expect(catalog.models).toEqual([]);
      expect(catalog.error).toContain("Google Cloud credentials");
    }).pipe(
      Effect.provide(unauthLayer),
      Effect.provideService(FetchHttpClient.Fetch, upstream),
      Effect.provideService(GoogleChirpStreamingTransport, streamingTransport),
      Effect.provideService(HostProcess.Environment, {}),
    );

    const apiKeyLayer = CloudSpeech.layer.pipe(
      Layer.provide(SecretResolverLayer.layer),
      Layer.provide(NodeCrypto.layerSecureRandom),
      Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, failingSpawner)),
      Layer.provide(NodeServices.layer),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
    );
    yield* Effect.gen(function* () {
      const service = yield* CloudSpeech.CloudSpeech;
      yield* Stream.runDrain(
        service.stream("google-chirp", {
          text: "Hello API key",
          model: "",
          voice: "",
          speed: 1.35,
          language: "en",
        }),
      );
      expect(grpcCalls).toHaveLength(1);
      expect(grpcCalls[0]!.headers["x-goog-api-key"]).toBe("gcp-api-key-123");
      expect(grpcCalls[0]!.headers["authorization"]).toBeUndefined();
    }).pipe(
      Effect.provide(apiKeyLayer),
      Effect.provideService(FetchHttpClient.Fetch, upstream),
      Effect.provideService(GoogleChirpStreamingTransport, streamingTransport),
      Effect.provideService(HostProcess.Environment, {
        GOOGLE_CLOUD_TTS_API_KEY: "gcp-api-key-123",
      }),
    );
  }),
);
