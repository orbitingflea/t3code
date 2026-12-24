import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthFilesystemReadScope, AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  VOICE_TURN_ENDPOINT_DEFAULT_THRESHOLD,
  VOICE_TURN_ENDPOINT_HTTP_PATH,
  VOICE_TURN_ENDPOINT_MAX_BODY_BYTES,
  VOICE_TURN_ENDPOINT_PREPARE_HTTP_PATH,
  VOICE_VAD_MODEL_HTTP_PATH,
  VoiceTurnEndpointErrorResponse,
  VoiceTurnEndpointPrepareResult,
  VoiceTurnEndpointResult,
} from "@t3tools/contracts/fork/voiceTurnEndpoint";
import { encodeSpeechPcm16, encodeSpeechWav } from "@t3tools/shared/speech";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";

import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as SpeechModelStore from "../../speech/SpeechModelStore.ts";
import * as VoiceTurnEndpointHttp from "./http.ts";
import * as SmartTurnService from "./SmartTurnService.ts";
import { buildSyntheticSmartTurnOnnx, makeToneSamples } from "./testFixture.ts";

const decodeResult = Schema.decodeUnknownEffect(VoiceTurnEndpointResult);
const decodePrepare = Schema.decodeUnknownEffect(VoiceTurnEndpointPrepareResult);
const decodeError = Schema.decodeUnknownEffect(VoiceTurnEndpointErrorResponse);

const makeHttpHarness = Effect.fn("VoiceTurnEndpointHttpTest.makeHttpHarness")(function* (
  options: {
    readonly bytes?: Uint8Array;
    readonly vadBytes?: Uint8Array;
    readonly bias?: number;
    readonly status?: number;
  } = {},
) {
  const modelBytes = options.bytes ?? buildSyntheticSmartTurnOnnx(options.bias ?? 3);
  const vadModelBytes =
    options.vadBytes ?? Uint8Array.from([0x08, 0x0a, 0x12, 0x03, 0x76, 0x61, 0x64]);
  const sha256 = Hex.encode(
    yield* (yield* Digest.Digest).digest(Digest.sha256, modelBytes).pipe(Effect.orDie),
  );
  const vadSha256 = Hex.encode(
    yield* (yield* Digest.Digest).digest(Digest.sha256, vadModelBytes).pipe(Effect.orDie),
  );
  const model: SpeechModelStore.ModelFile = {
    id: "fixture/smart-turn-v3",
    revision: "a".repeat(40),
    filename: "smart-turn-fixture.onnx",
    size: modelBytes.byteLength,
    sha256,
  };
  const vadModel: SpeechModelStore.ModelFile = {
    id: "fixture/silero-vad",
    revision: "b".repeat(40),
    filename: "silero-vad-fixture.onnx",
    size: vadModelBytes.byteLength,
    sha256: vadSha256,
  };
  const requests: string[] = [];
  const downloadClient = HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push(request.url);
      const payload = request.url.includes("silero-vad-fixture.onnx") ? vadModelBytes : modelBytes;
      return HttpClientResponse.fromWeb(
        request,
        options.status !== undefined
          ? new Response("unavailable", { status: options.status })
          : new Response(Buffer.from(payload), {
              status: 200,
              headers: { "content-length": String(payload.byteLength) },
            }),
      );
    }),
  );

  const baseSupport = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "smart-turn-http-",
    name: "smart-turn-http",
  });
  const layerAuth = EnvironmentAuth.layer.pipe(
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provideMerge(baseSupport),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerStore = SpeechModelStore.layer.pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, downloadClient)),
    Layer.provideMerge(baseSupport),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerService = SmartTurnService.makeLayer({ model, vadModel }).pipe(
    Layer.provideMerge(layerStore),
    Layer.provide(NodeServices.layer),
  );
  const layerHttp = HttpRouter.serve(VoiceTurnEndpointHttp.layer, {
    disableListenLog: true,
    disableLogger: true,
  }).pipe(
    Layer.provideMerge(NodeHttpServer.layerTest),
    Layer.provideMerge(layerService),
    Layer.provideMerge(layerAuth),
  );
  return { requests, vadModelBytes, layerHttp };
});

it.live("enforces auth/scopes and serves prepare, WAV, PCM16, and validation errors", () =>
  Effect.gen(function* () {
    const { requests, layerHttp } = yield* makeHttpHarness({ bias: 3 });
    yield* Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const client = yield* HttpClient.HttpClient;
      const operatorToken = (yield* auth.issueSession({ scopes: [AuthOrchestrationOperateScope] }))
        .token;
      const readOnlyToken = (yield* auth.issueSession({ scopes: [AuthFilesystemReadScope] })).token;
      const authHeader = `Bearer ${operatorToken}`;

      expect(
        (yield* client.execute(HttpClientRequest.post(VOICE_TURN_ENDPOINT_PREPARE_HTTP_PATH)))
          .status,
      ).toBe(401);
      expect(
        (yield* client.execute(HttpClientRequest.post(VOICE_TURN_ENDPOINT_HTTP_PATH))).status,
      ).toBe(401);
      expect(
        (yield* client.execute(
          HttpClientRequest.post(VOICE_TURN_ENDPOINT_PREPARE_HTTP_PATH).pipe(
            HttpClientRequest.setHeader("authorization", `Bearer ${readOnlyToken}`),
          ),
        )).status,
      ).toBe(403);

      const wav = encodeSpeechWav(makeToneSamples());
      const [prepareRes, wavRes] = yield* Effect.all(
        [
          client.execute(
            HttpClientRequest.post(VOICE_TURN_ENDPOINT_PREPARE_HTTP_PATH).pipe(
              HttpClientRequest.setHeader("authorization", authHeader),
            ),
          ),
          client.execute(
            HttpClientRequest.post(VOICE_TURN_ENDPOINT_HTTP_PATH).pipe(
              HttpClientRequest.setHeader("authorization", authHeader),
              HttpClientRequest.setBody(HttpBody.uint8Array(wav, "audio/wav")),
            ),
          ),
        ],
        { concurrency: "unbounded" },
      );

      expect(requests).toHaveLength(1);
      expect(prepareRes.status).toBe(200);
      expect(prepareRes.headers["cache-control"]).toBe("no-store");
      expect(yield* decodePrepare(yield* prepareRes.json)).toEqual({
        ready: true,
        earlyChunkSupported: true,
      });

      expect(wavRes.status).toBe(200);
      expect(wavRes.headers["cache-control"]).toBe("no-store");
      const wavResult = yield* decodeResult(yield* wavRes.json);
      expect(wavResult.complete).toBe(true);
      expect(wavResult.probability).toBeGreaterThan(0.9);
      expect(wavResult.threshold).toBe(VOICE_TURN_ENDPOINT_DEFAULT_THRESHOLD);

      const pcmRes = yield* client.execute(
        HttpClientRequest.post(VOICE_TURN_ENDPOINT_HTTP_PATH).pipe(
          HttpClientRequest.setHeader("authorization", authHeader),
          HttpClientRequest.setBody(
            HttpBody.uint8Array(
              encodeSpeechPcm16(makeToneSamples(0.25)),
              "application/octet-stream",
            ),
          ),
        ),
      );
      expect(pcmRes.status).toBe(200);
      expect((yield* decodeResult(yield* pcmRes.json)).complete).toBe(true);

      const badRes = yield* client.execute(
        HttpClientRequest.post(VOICE_TURN_ENDPOINT_HTTP_PATH).pipe(
          HttpClientRequest.setHeader("authorization", authHeader),
          HttpClientRequest.setBody(HttpBody.uint8Array(new Uint8Array(3), "audio/wav")),
        ),
      );
      expect(badRes.status).toBe(400);
      expect((yield* decodeError(yield* badRes.json)).code).toBe("invalid_audio");

      const oversizedRes = yield* client.execute(
        HttpClientRequest.post(VOICE_TURN_ENDPOINT_HTTP_PATH).pipe(
          HttpClientRequest.setHeader("authorization", authHeader),
          HttpClientRequest.setBody(
            HttpBody.uint8Array(
              new Uint8Array(VOICE_TURN_ENDPOINT_MAX_BODY_BYTES + 2),
              "application/octet-stream",
            ),
          ),
        ),
      );
      expect(oversizedRes.status).toBe(400);
      expect((yield* decodeError(yield* oversizedRes.json)).code).toBe("invalid_audio");

      expect((yield* client.execute(HttpClientRequest.get(VOICE_VAD_MODEL_HTTP_PATH))).status).toBe(
        401,
      );
      expect(
        (yield* client.execute(
          HttpClientRequest.get(VOICE_VAD_MODEL_HTTP_PATH).pipe(
            HttpClientRequest.setHeader("authorization", `Bearer ${readOnlyToken}`),
          ),
        )).status,
      ).toBe(403);

      const vadRes = yield* client.execute(
        HttpClientRequest.get(VOICE_VAD_MODEL_HTTP_PATH).pipe(
          HttpClientRequest.setHeader("authorization", authHeader),
        ),
      );
      expect(vadRes.status).toBe(200);
      expect(vadRes.headers["content-type"]).toBe("application/octet-stream");
      expect(vadRes.headers["cache-control"]).toBe("private, max-age=86400, immutable");
      expect(new Uint8Array(yield* vadRes.arrayBuffer)).toEqual(
        Uint8Array.from([0x08, 0x0a, 0x12, 0x03, 0x76, 0x61, 0x64]),
      );
    }).pipe(Effect.provide(layerHttp));
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.live("maps low probability, download failures (503), and load failures (500)", () =>
  Effect.gen(function* () {
    const low = yield* makeHttpHarness({ bias: -3 });
    yield* Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const client = yield* HttpClient.HttpClient;
      const token = (yield* auth.issueSession({ scopes: [AuthOrchestrationOperateScope] })).token;
      const res = yield* client.execute(
        HttpClientRequest.post(VOICE_TURN_ENDPOINT_HTTP_PATH).pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${token}`),
          HttpClientRequest.setBody(
            HttpBody.uint8Array(encodeSpeechWav(makeToneSamples()), "audio/wav"),
          ),
        ),
      );
      expect(res.status).toBe(200);
      const parsed = yield* decodeResult(yield* res.json);
      expect(parsed.complete).toBe(false);
      expect(parsed.probability).toBeLessThan(0.1);
    }).pipe(Effect.provide(low.layerHttp));

    const failing = yield* makeHttpHarness({ status: 503 });
    yield* Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const client = yield* HttpClient.HttpClient;
      const token = (yield* auth.issueSession({ scopes: [AuthOrchestrationOperateScope] })).token;
      const res = yield* client.execute(
        HttpClientRequest.post(VOICE_TURN_ENDPOINT_PREPARE_HTTP_PATH).pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${token}`),
        ),
      );
      expect(res.status).toBe(503);
      const parsed = yield* decodeError(yield* res.json);
      expect(parsed.code).toBe("model_download_failed");
      expect(parsed.detail).toBe("The model download server answered with HTTP 503.");

      const vadFail = yield* client.execute(
        HttpClientRequest.get(VOICE_VAD_MODEL_HTTP_PATH).pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${token}`),
        ),
      );
      expect(vadFail.status).toBe(503);
      const vadFailBody = yield* decodeError(yield* vadFail.json);
      expect(vadFailBody.code).toBe("model_download_failed");
      expect(vadFailBody.message).toContain("Silero VAD");
    }).pipe(Effect.provide(failing.layerHttp));

    const corrupt = yield* makeHttpHarness({ bytes: Uint8Array.from([1, 2, 3, 4]) });
    yield* Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const client = yield* HttpClient.HttpClient;
      const token = (yield* auth.issueSession({ scopes: [AuthOrchestrationOperateScope] })).token;
      const res = yield* client.execute(
        HttpClientRequest.post(VOICE_TURN_ENDPOINT_PREPARE_HTTP_PATH).pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${token}`),
        ),
      );
      expect(res.status).toBe(500);
      const parsed = yield* decodeError(yield* res.json);
      expect(parsed.code).toBe("inference_failed");
      expect(parsed.detail).toBeUndefined();
    }).pipe(Effect.provide(corrupt.layerHttp));
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);
