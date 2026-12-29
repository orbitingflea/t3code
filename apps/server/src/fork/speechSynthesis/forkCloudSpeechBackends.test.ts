import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  GOOGLE_CHIRP_TTS_MODEL_ID,
  OPENAI_REALTIME_TTS_DEFAULT_MODEL,
  OPENAI_REALTIME_TTS_FLAGSHIP_MODEL,
} from "@t3tools/contracts/fork/cloudSpeechSynthesis";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { SpeechSynthesisRequest } from "@t3tools/contracts/readAloud";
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
import { EnvHttpProxyAgent, MockAgent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { describe, expect, vi } from "vite-plus/test";
import * as SecretResolverLayer from "../../secrets/SecretResolver.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as CloudSpeech from "../../speech/CloudSpeech.ts";
import { encodeGrpcMessage, makeGrpcDispatcher, readGrpcMessages } from "./googleChirpGrpc.ts";
import { GoogleChirpDispatcher, resolveGoogleChirpVoice } from "./googleChirpTts.ts";
import {
  OpenAiRealtimeWebSocketFactory,
  type OpenAiRealtimeSocketLike,
} from "./openAiRealtimeTts.ts";

const request = (overrides: Partial<SpeechSynthesisRequest> = {}): SpeechSynthesisRequest => ({
  text: "Hello",
  model: "",
  voice: "",
  speed: 1.35,
  language: "en",
  ...overrides,
});

const TONE = Buffer.from(
  Int16Array.from({ length: 2400 }, (_, index) => Math.round(Math.sin(index / 8) * 12_000)).buffer,
);

class FakeRealtimeSocket implements OpenAiRealtimeSocketLike {
  readonly sent: Array<Record<string, unknown>> = [];
  closed = false;
  private readonly listeners = new Map<string, Array<(event: never) => void>>();

  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close() {
    this.closed = true;
  }

  addEventListener(type: string, listener: (event: never) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  emit(type: string, event: unknown = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event as never);
  }

  message(event: Record<string, unknown>) {
    this.emit("message", { data: JSON.stringify(event) });
  }
}

/** Opens fake sockets that answer once connected. */
function fakeRealtime(answer: (socket: FakeRealtimeSocket) => void) {
  const opened: Array<{
    url: string;
    headers: Readonly<Record<string, string>>;
    socket: FakeRealtimeSocket;
  }> = [];
  const factory = (url: string, headers: Readonly<Record<string, string>>) => {
    const socket = new FakeRealtimeSocket();
    opened.push({ url, headers, socket });
    queueMicrotask(() => {
      socket.emit("open");
      answer(socket);
    });
    return socket;
  };
  return { opened, layer: Layer.succeed(OpenAiRealtimeWebSocketFactory, factory) };
}

const audioDelta = { type: "response.output_audio.delta", delta: TONE.toString("base64") };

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

const noGcloud = makeFakeSpawner(() => ({ stdout: "", exitCode: 1 }));

const cloudSpeech = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"] = noGcloud,
  managedPolicy?: ManagedPolicySummary,
  settings?: Parameters<typeof ServerSettings.ServerSettingsService.layerTest>[0],
) =>
  CloudSpeech.layer.pipe(
    Layer.provide(SecretResolverLayer.layer),
    Layer.provide(NodeCrypto.layerSecureRandom),
    Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
    Layer.provide(NodeServices.layer),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(ServerSettings.ServerSettingsService.layerTest(settings ?? {}, managedPolicy)),
  );

const isMp3 = (part: CloudSpeech.SpeechSynthesisPart): part is Uint8Array =>
  part instanceof Uint8Array;

function mp3SampleRate(bytes: Uint8Array) {
  expect(bytes[0]).toBe(0xff);
  const rates = { 0: [11025, 12000, 8000], 2: [22050, 24000, 16000], 3: [44100, 48000, 32000] };
  return rates[((bytes[1]! >> 3) & 3) as 0 | 2 | 3][(bytes[2]! >> 2) & 3];
}

describe("resolveGoogleChirpVoice", () => {
  it("keeps a full Chirp 3 HD voice name", () => {
    expect(resolveGoogleChirpVoice("en-GB-Chirp3-HD-Charon", "zh", "你好")).toEqual({
      languageCode: "en-GB",
      name: "en-GB-Chirp3-HD-Charon",
    });
  });

  it.each([
    ["zh", "Hello", "cmn-CN"],
    ["zh-TW", "你好", "cmn-CN"],
    ["zh-Hant", "你好", "cmn-CN"],
    ["he", "Shalom", "he-IL"],
    ["nb", "Hei", "nb-NO"],
    ["ar", "مرحبا", "ar-XA"],
    ["en-GB", "Hello", "en-GB"],
    ["fa", "Hello", "en-US"],
    ["xx", "你好", "cmn-CN"],
    ["auto", "今日は晴れです", "ja-JP"],
    ["auto", "你好，测试 T3 Code", "cmn-CN"],
    ["auto", "Запустите T3 Code ещё раз", "ru-RU"],
    ["auto", "नमस्ते दुनिया", "hi-IN"],
    ["auto", "مرحبا بالعالم", "ar-XA"],
    ["auto", "Use α and β in this formula", "en-US"],
  ])("speaks language %s of %j with a %s voice", (language, text, languageCode) => {
    expect(resolveGoogleChirpVoice("", language, text)).toEqual({
      languageCode,
      name: `${languageCode}-Chirp3-HD-Algenib`,
    });
  });
});

it.effect("speaks through OpenAI Realtime with the host key until Settings has one", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-openai-tts-" });
    const keyDirectory = path.join(home, ".config", "openai");
    yield* fs.makeDirectory(keyDirectory, { recursive: true });
    yield* fs.writeFileString(path.join(keyDirectory, "api-key"), "sk-host,key/with:symbols\n");
    const { opened, layer } = fakeRealtime((socket) => {
      socket.message(audioDelta);
      socket.message({ type: "response.done", response: { status: "completed" } });
    });

    yield* Effect.gen(function* () {
      const service = yield* CloudSpeech.CloudSpeech;
      // The host key must not switch on dictation, which only a Settings key does.
      expect((yield* service.configured()).openai).toBe(false);
      const catalog = yield* service.synthesisModels("openai-realtime");
      expect(catalog).toMatchObject({ apiKeyProvider: "openai", hostAuthAvailable: true });
      expect(catalog.models.map(({ id }) => id)).toEqual([
        OPENAI_REALTIME_TTS_DEFAULT_MODEL,
        OPENAI_REALTIME_TTS_FLAGSHIP_MODEL,
      ]);

      const rejected = yield* service
        .stream("openai-realtime", request({ model: "gpt-4o-mini-tts" }))
        .pipe(Stream.runDrain, Effect.flip);
      expect(rejected).toMatchObject({ reason: "model-unavailable" });
      expect(opened).toHaveLength(0);

      const parts = yield* service
        .stream(
          "openai-realtime",
          request({
            text: "你好，T3 Code。",
            model: OPENAI_REALTIME_TTS_FLAGSHIP_MODEL,
            voice: "cedar",
          }),
        )
        .pipe(Stream.runCollect);
      expect(mp3SampleRate(Buffer.concat(parts.filter(isMp3)))).toBe(24_000);
      expect(parts.find((part) => "pcm" in part)).toMatchObject({ rate: 24_000, startSeconds: 0 });

      const { url, headers, socket } = opened[0]!;
      expect(url).toBe(
        `wss://api.openai.com/v1/realtime?model=${OPENAI_REALTIME_TTS_FLAGSHIP_MODEL}`,
      );
      expect(headers).toEqual({ Authorization: "Bearer sk-host,key/with:symbols" });
      expect(socket.sent).toMatchObject([
        {
          type: "session.update",
          session: {
            type: "realtime",
            output_modalities: ["audio"],
            audio: {
              output: { voice: "cedar", speed: 1.35, format: { type: "audio/pcm", rate: 24_000 } },
            },
          },
        },
        {
          type: "conversation.item.create",
          item: { role: "user", content: [{ type: "input_text", text: "你好，T3 Code。" }] },
        },
        { type: "response.create" },
      ]);
      expect(socket.closed).toBe(true);

      yield* service.setKey("openai", Redacted.make("sk-settings"));
      yield* service.stream("openai-realtime", request()).pipe(Stream.runDrain);
      expect(opened[1]!.headers).toEqual({ Authorization: "Bearer sk-settings" });
      expect(opened[1]!.socket.sent[0]).toMatchObject({
        session: { audio: { output: { voice: "marin" } } },
      });
    }).pipe(
      Effect.provide(cloudSpeech().pipe(Layer.provide(layer))),
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, {}),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("closes the OpenAI Realtime WebSocket when playback stops early", () => {
  const { opened, layer } = fakeRealtime((socket) => socket.message(audioDelta));
  return Effect.gen(function* () {
    const service = yield* CloudSpeech.CloudSpeech;
    const first = yield* service
      .stream("openai-realtime", request())
      .pipe(Stream.take(1), Stream.runCollect);
    expect(first).toHaveLength(1);
    expect(opened[0]!.socket.closed).toBe(true);
  }).pipe(
    Effect.provide(cloudSpeech().pipe(Layer.provide(layer))),
    Effect.provideService(HostProcess.Environment, { OPENAI_API_KEY: "sk-barge-in" }),
  );
});

const failedResponse = (error: Record<string, string>) => ({
  type: "response.done",
  response: { status: "failed", status_details: { error } },
});

it.effect.each([
  ["rate-limit", { type: "error", error: { code: "rate_limit_exceeded", message: "Too many" } }],
  ["rejected-key", { type: "error", error: { code: "invalid_api_key" } }],
  ["rejected-key", failedResponse({ type: "authentication_error" })],
  ["unavailable", { type: "response.done", response: { status: "incomplete" } }],
  // Finishing without audio would otherwise play silence as if the reply had been spoken.
  ["unavailable", { type: "response.done", response: { status: "completed" } }],
] as const)("reports %s for the OpenAI Realtime event %j", ([reason, event]) =>
  Effect.gen(function* () {
    const service = yield* CloudSpeech.CloudSpeech;
    const error = yield* service
      .stream("openai-realtime", request())
      .pipe(Stream.runDrain, Effect.flip);
    expect(error).toMatchObject({ provider: "openai-realtime", reason });
  }).pipe(
    Effect.provide(
      cloudSpeech().pipe(Layer.provide(fakeRealtime((socket) => socket.message(event)).layer)),
    ),
    Effect.provideService(HostProcess.Environment, { OPENAI_API_KEY: "sk-test" }),
  ),
);

it.effect("leaves host credentials unused when the managed policy locks speech credentials", () =>
  Effect.gen(function* () {
    const service = yield* CloudSpeech.CloudSpeech;
    const openAiCatalog = yield* service.synthesisModels("openai-realtime");
    expect(openAiCatalog).toMatchObject({
      hostAuthAvailable: false,
      models: [],
      errorReason: "policy-blocked",
    });
    expect(openAiCatalog.error).toContain("managed policy");
    expect(openAiCatalog.error).not.toContain("missing");

    const chirpCatalog = yield* service.synthesisModels("google-chirp");
    expect(chirpCatalog).toMatchObject({
      hostAuthAvailable: false,
      models: [],
      errorReason: "policy-blocked",
    });
    expect(chirpCatalog.error).toContain("managed policy");
    expect(chirpCatalog.error).not.toContain("missing");

    for (const provider of ["openai-realtime", "google-chirp"] as const) {
      const error = yield* service.stream(provider, request()).pipe(Stream.runDrain, Effect.flip);
      expect(error).toMatchObject({ provider, reason: "policy-blocked" });
      expect(error.message).toContain("managed policy");
      expect(error.message).not.toContain("missing");
      expect(error.message).not.toContain("Settings → Voice");
    }
  }).pipe(
    Effect.provide(
      cloudSpeech(noGcloud, {
        organization: "Example Corp",
        lockedSettings: ["cloudSpeechCredentials"],
      }),
    ),
    Effect.provideService(HostProcess.Environment, {
      OPENAI_API_KEY: "sk-host",
      GOOGLE_CLOUD_TTS_API_KEY: "host-key",
    }),
  ),
);

it.effect(
  "uses a policy-locked OpenAI Settings key without falling back to host credentials",
  () => {
    const { opened, layer } = fakeRealtime((socket) => {
      socket.message(audioDelta);
      socket.message({ type: "response.done", response: { status: "completed" } });
    });
    return Effect.gen(function* () {
      const service = yield* CloudSpeech.CloudSpeech;
      const catalog = yield* service.synthesisModels("openai-realtime");
      expect(catalog.hostAuthAvailable).toBe(false);
      expect(catalog.error).toBeUndefined();
      expect(catalog.models.length).toBeGreaterThan(0);

      yield* service.stream("openai-realtime", request()).pipe(Stream.runDrain);
      expect(opened[0]!.headers).toEqual({ Authorization: "Bearer sk-managed-corp" });
    }).pipe(
      Effect.provide(
        cloudSpeech(
          noGcloud,
          {
            organization: "Example Corp",
            lockedSettings: ["cloudSpeechCredentials.openai"],
          },
          {
            cloudSpeechCredentials: {
              openai: "sk-managed-corp",
              xai: "",
              openrouter: "",
              elevenlabs: "",
            },
          },
        ).pipe(Layer.provide(layer)),
      ),
      Effect.provideService(HostProcess.Environment, {
        OPENAI_API_KEY: "sk-host",
      }),
    );
  },
);

it.effect("keeps using host credentials when the managed policy locks another provider's key", () =>
  Effect.gen(function* () {
    const service = yield* CloudSpeech.CloudSpeech;
    for (const provider of ["openai-realtime", "google-chirp"] as const)
      expect(yield* service.synthesisModels(provider)).toMatchObject({ hostAuthAvailable: true });
  }).pipe(
    Effect.provide(
      cloudSpeech(noGcloud, {
        organization: "Example Corp",
        lockedSettings: ["cloudSpeechCredentials.elevenlabs"],
      }),
    ),
    Effect.provideService(FetchHttpClient.Fetch, async () => Response.json({ voices: [] })),
    Effect.provideService(HostProcess.Environment, {
      OPENAI_API_KEY: "sk-host",
      GOOGLE_CLOUD_TTS_API_KEY: "host-key",
    }),
  ),
);

it("reads gRPC messages from chunks split anywhere and rejects a cut-off body", async () => {
  const messages = ["first", "", "a longer third message"].map((text) => Buffer.from(text));
  const body = Buffer.concat(messages.map(encodeGrpcMessage));
  const chunks = async function* (bytes: Uint8Array, size: number) {
    for (let start = 0; start < bytes.length; start += size)
      yield bytes.subarray(start, start + size);
  };
  for (const size of [1, 7, body.length]) {
    const read: string[] = [];
    for await (const message of readGrpcMessages(chunks(body, size))) read.push(String(message));
    expect(read).toEqual(messages.map(String));
  }
  await expect(async () => {
    for await (const _ of readGrpcMessages(chunks(body.subarray(0, -1), 7))) void _;
  }).rejects.toThrow("ended inside a message");
});

/** A `StreamingSynthesizeResponse` whose `audio_content` is `pcm`. */
function audioMessage(pcm: Uint8Array) {
  const length = [(pcm.byteLength & 0x7f) | 0x80, pcm.byteLength >>> 7];
  return encodeGrpcMessage(Buffer.concat([Uint8Array.from([0x0a, ...length]), pcm]));
}

function fakeGoogle() {
  const calls: Array<{ headers: Record<string, string>; body: string }> = [];
  const agent = new MockAgent();
  agent.disableNetConnect();
  const pool = agent.get("https://texttospeech.googleapis.com");
  return {
    calls,
    layer: Layer.succeed(GoogleChirpDispatcher, () => pool),
    answer: (
      body: Uint8Array,
      status: { headers?: Record<string, string>; trailers?: Record<string, string> },
    ) =>
      pool
        .intercept({
          path: "/google.cloud.texttospeech.v1.TextToSpeech/StreamingSynthesize",
          method: "POST",
        })
        .reply((call) => {
          calls.push({
            headers: call.headers as Record<string, string>,
            body: Buffer.from(call.body as unknown as Uint8Array).toString(),
          });
          return { statusCode: 200, data: Buffer.from(body), responseOptions: status };
        }),
  };
}

const spoken = Buffer.concat([
  audioMessage(TONE.subarray(0, 2400)),
  audioMessage(TONE.subarray(2400)),
]);
const ok = { trailers: { "grpc-status": "0" } };

it.effect("lists and streams Google Chirp 3 HD with one cached gcloud credential", () => {
  const google = fakeGoogle();
  let tokens = 0;
  let projects = 0;
  const gcloud = makeFakeSpawner((args) => ({
    stdout: args[0] === "auth" ? `token-${++tokens}\n` : `project-${++projects}\n`,
  }));
  const voices = {
    voices: [
      { name: "cmn-CN-Chirp3-HD-Aoede", languageCodes: ["cmn-CN"], ssmlGender: "FEMALE" },
      { name: "cmn-CN-Chirp3-HD-Algenib", languageCodes: ["cmn-CN"], ssmlGender: "MALE" },
      { name: "en-US-Chirp3-HD-Algenib", languageCodes: ["en-US"], ssmlGender: "MALE" },
      { name: "en-US-Standard-A", languageCodes: ["en-US"], ssmlGender: "MALE" },
    ],
  };
  const speak = (overrides?: Partial<SpeechSynthesisRequest>) =>
    CloudSpeech.CloudSpeech.pipe(
      Effect.flatMap((service) =>
        service.stream("google-chirp", request(overrides)).pipe(Stream.runCollect),
      ),
    );
  return Effect.gen(function* () {
    const service = yield* CloudSpeech.CloudSpeech;
    expect(yield* service.synthesisModels("google-chirp")).toMatchObject({
      apiKeyProvider: null,
      hostAuthAvailable: true,
      models: [
        {
          id: GOOGLE_CHIRP_TTS_MODEL_ID,
          voices: ["Algenib", "Aoede"],
          voiceNames: { Algenib: "Algenib (Male)", Aoede: "Aoede (Female)" },
          languages: ["en", "zh"],
        },
      ],
    });
    // Paid Gemini TTS models must never be billed.
    expect(yield* Effect.flip(speak({ model: "gemini-2.5-flash-tts" }))).toMatchObject({
      reason: "model-unavailable",
    });

    google.answer(spoken, ok);
    const parts = yield* speak({ text: "你好，实测。", voice: "Aoede", language: "auto" });
    expect(mp3SampleRate(Buffer.concat(parts.filter(isMp3)))).toBe(24_000);
    expect(parts.filter((part) => "pcm" in part)).toMatchObject([
      { rate: 24_000, startSeconds: 0 },
      { rate: 24_000, startSeconds: 0.05 },
    ]);
    expect(google.calls[0]!.headers).toMatchObject({
      authorization: "Bearer token-1",
      "x-goog-user-project": "project-1",
      "content-type": "application/grpc",
      te: "trailers",
    });
    expect(google.calls[0]!.body).toContain("cmn-CN-Chirp3-HD-Aoede");
    expect(google.calls[0]!.body).toContain("你好，实测。");

    // Google reports a rejected token in the headers of an empty response.
    google.answer(Buffer.alloc(0), { headers: { "grpc-status": "16" } });
    expect(yield* Effect.flip(speak())).toMatchObject({ reason: "rejected-key" });
    google.answer(spoken, ok);
    yield* speak();
    expect(google.calls.at(-1)!.headers).toMatchObject({
      authorization: "Bearer token-2",
      "x-goog-user-project": "project-2",
    });

    // A message that cannot be read must not pass for a complete reply with a gap in it.
    const malformed = encodeGrpcMessage(Uint8Array.from([0x0a, 0x7f, 0x00]));
    google.answer(Buffer.concat([spoken, malformed]), ok);
    expect(yield* Effect.flip(speak())).toMatchObject({ reason: "unavailable" });
  }).pipe(
    Effect.provide(cloudSpeech(gcloud).pipe(Layer.provide(google.layer))),
    Effect.provideService(FetchHttpClient.Fetch, async () => Response.json(voices)),
    Effect.provideService(HostProcess.Environment, {}),
  );
});

it.effect("uses GOOGLE_CLOUD_TTS_API_KEY and reports a host without Google credentials", () => {
  const google = fakeGoogle();
  const test = Effect.gen(function* () {
    const service = yield* CloudSpeech.CloudSpeech;
    return yield* service.stream("google-chirp", request()).pipe(Stream.runDrain, Effect.result);
  }).pipe(Effect.provide(cloudSpeech().pipe(Layer.provide(google.layer))));
  return Effect.gen(function* () {
    google.answer(spoken, ok);
    yield* test.pipe(
      Effect.provideService(HostProcess.Environment, { GOOGLE_CLOUD_TTS_API_KEY: "host-key" }),
      Effect.flatMap(Effect.fromResult),
    );
    expect(google.calls[0]!.headers).toMatchObject({ "x-goog-api-key": "host-key" });
    expect(google.calls[0]!.headers).not.toHaveProperty("authorization");

    const missing = yield* test.pipe(Effect.provideService(HostProcess.Environment, {}));
    expect(missing).toMatchObject({ failure: { reason: "missing-key" } });
  });
});

it("makeGrpcDispatcher preserves a legacy v1 EnvHttpProxyAgent", async () => {
  const previous = getGlobalDispatcher();
  const globals = globalThis as Record<symbol, unknown>;
  let dispatcher: ReturnType<typeof makeGrpcDispatcher> | undefined;
  let restored: ReturnType<typeof getGlobalDispatcher> | undefined;
  try {
    for (const name of [
      "http_proxy",
      "HTTP_PROXY",
      "https_proxy",
      "HTTPS_PROXY",
      "no_proxy",
      "NO_PROXY",
    ])
      vi.stubEnv(name, "");
    globals[Symbol.for("undici.globalDispatcher.1")] = {
      constructor: { name: "EnvHttpProxyAgent" },
    };
    globals[Symbol.for("undici.globalDispatcher.2")] = undefined;

    dispatcher = makeGrpcDispatcher();
    restored = getGlobalDispatcher();
    expect(dispatcher).toBeInstanceOf(EnvHttpProxyAgent);
  } finally {
    vi.unstubAllEnvs();
    await dispatcher?.destroy();
    if (restored !== previous) await restored?.destroy();
    setGlobalDispatcher(previous);
  }
});
