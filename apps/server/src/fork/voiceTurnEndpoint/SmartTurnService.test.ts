import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { VOICE_TURN_ENDPOINT_DEFAULT_THRESHOLD, VoiceTurnEndpointResult } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerConfig from "../../config.ts";
import * as SpeechModelStore from "../../speech/SpeechModelStore.ts";
import * as SmartTurnService from "./SmartTurnService.ts";

const utf8 = new TextEncoder();
const decodeResult = Schema.decodeUnknownSync(VoiceTurnEndpointResult);
const isInferenceError = Schema.is(SmartTurnService.SmartTurnInferenceError);
const baseDeps = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

const varint = (v: number): Uint8Array => {
  const out: number[] = [];
  for (let n = BigInt.asUintN(64, BigInt(v)); ;) {
    const b = Number(n & 0x7fn);
    n >>= 7n;
    out.push(n === 0n ? b : b | 0x80);
    if (n === 0n) return Uint8Array.from(out);
  }
};
const fv = (f: number, v: number) => Buffer.concat([varint(f << 3), varint(v)]);
const fb = (f: number, b: Uint8Array) =>
  Buffer.concat([varint((f << 3) | 2), varint(b.byteLength), b]);
const fsField = (f: number, s: string) => fb(f, utf8.encode(s));

function buildSyntheticSmartTurnOnnx(bias: number): Uint8Array {
  const tensor = (name: string, dims: number[]) =>
    Buffer.concat([
      fsField(1, name),
      fb(
        2,
        fb(1, Buffer.concat([fv(1, 1), fb(2, Buffer.concat(dims.map((d) => fb(1, fv(1, d)))))])),
      ),
    ]);
  const node = (op: string, ins: string[], outs: string[], attrs: Uint8Array[] = []) =>
    Buffer.concat([
      ...ins.map((i) => fsField(1, i)),
      ...outs.map((o) => fsField(2, o)),
      fsField(4, op),
      ...attrs.map((a) => fb(5, a)),
    ]);
  const buf = new ArrayBuffer(4);
  new DataView(buf).setFloat32(0, bias, true);
  const axes = Buffer.concat([fsField(1, "axes"), fv(7, 1), fv(7, 2), fv(20, 7)]);
  const keepdims = Buffer.concat([fsField(1, "keepdims"), fv(3, 1), fv(20, 2)]);
  const graph = Buffer.concat([
    fb(1, node("ReduceMean", ["input_features"], ["mean"], [axes, keepdims])),
    fb(1, node("Add", ["mean", "bias"], ["shifted"])),
    fb(1, node("Sigmoid", ["shifted"], ["logits"])),
    fsField(2, "smart_turn_fixture"),
    fb(5, Buffer.concat([fv(2, 1), fsField(8, "bias"), fb(9, new Uint8Array(buf))])),
    fb(11, tensor("input_features", [1, 80, 800])),
    fb(12, tensor("logits", [1, 1, 1])),
  ]);
  return Buffer.concat([fv(1, 7), fb(7, graph), fb(8, fv(2, 13))]);
}

const tone = (seconds = 0.5) =>
  Float32Array.from(
    { length: Math.floor(seconds * 16_000) },
    (_, i) => 0.3 * Math.sin((2 * Math.PI * 440 * i) / 16_000),
  );

const failError = <A, E>(exit: Exit.Exit<A, E>): E | undefined =>
  Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail"
    ? exit.cause.reasons[0].error
    : undefined;

const makeHarness = Effect.fn("SmartTurnServiceTest.makeHarness")(function* (
  options: {
    readonly bytes?: Uint8Array;
    readonly bias?: number;
    readonly status?: number;
    readonly gate?: Deferred.Deferred<void>;
    readonly started?: Deferred.Deferred<void>;
    readonly downloadTimeout?: Duration.Input;
  } = {},
) {
  const modelBytes = options.bytes ?? buildSyntheticSmartTurnOnnx(options.bias ?? 3);
  const sha256 = Hex.encode(
    yield* (yield* Digest.Digest).digest(Digest.sha256, modelBytes).pipe(Effect.orDie),
  );
  const model: SpeechModelStore.ModelFile = {
    id: "fixture/smart-turn-v3",
    revision: "a".repeat(40),
    filename: "smart-turn-fixture.onnx",
    size: modelBytes.byteLength,
    sha256,
  };
  const requests: string[] = [];
  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      requests.push(request.url);
      if (options.started !== undefined) {
        yield* Deferred.succeed(options.started, undefined).pipe(Effect.ignore);
      }
      if (options.gate !== undefined) yield* Deferred.await(options.gate);
      return HttpClientResponse.fromWeb(
        request,
        options.status !== undefined
          ? new Response("err", { status: options.status })
          : new Response(Buffer.from(modelBytes), {
              status: 200,
              headers: { "content-length": String(modelBytes.byteLength) },
            }),
      );
    }),
  );
  const tempDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
    prefix: "smart-turn-svc-",
  });
  const layerStore = SpeechModelStore.layer.pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    Layer.provide(ServerConfig.layerTest(tempDir, tempDir)),
    Layer.provide(baseDeps),
  );
  const serviceOptions =
    options.downloadTimeout !== undefined
      ? { model, downloadTimeout: options.downloadTimeout }
      : { model };
  return {
    requests,
    layer: SmartTurnService.makeLayer(serviceOptions).pipe(Layer.provideMerge(layerStore)),
  };
});

const withService = <A, E, LE>(
  layer: Layer.Layer<SmartTurnService.SmartTurnService, LE>,
  use: (service: SmartTurnService.SmartTurnService["Service"]) => Effect.Effect<A, E>,
) => SmartTurnService.SmartTurnService.pipe(Effect.flatMap(use), Effect.provide(layer));

it.live("acquires, caches, single-flights, detects turns, and recovers after release", () =>
  Effect.gen(function* () {
    expect(SmartTurnService.SMART_TURN_V3_MODEL.sha256).toHaveLength(64);
    const { requests, layer } = yield* makeHarness({ bias: 3 });
    yield* withService(layer, (service) =>
      Effect.gen(function* () {
        const [, first] = yield* Effect.all([service.prepare, service.detectEndOfTurn(tone())], {
          concurrency: "unbounded",
        });
        expect(requests).toHaveLength(1);
        const parsed = decodeResult(first);
        expect(parsed.complete).toBe(true);
        expect(parsed.probability).toBeGreaterThan(0.9);
        expect(parsed.threshold).toBe(VOICE_TURN_ENDPOINT_DEFAULT_THRESHOLD);
        expect(parsed.inferenceMs).toBeGreaterThanOrEqual(0);

        yield* service.release;
        expect((yield* service.detectEndOfTurn(tone(0.25))).complete).toBe(true);
        expect(requests).toHaveLength(1);

        const err = failError(yield* Effect.exit(service.detectEndOfTurn(new Float32Array(0))));
        expect(err).toBeInstanceOf(SmartTurnService.SmartTurnInvalidAudioError);
        const nanErr = failError(
          yield* Effect.exit(service.detectEndOfTurn(Float32Array.from([0.1, Number.NaN]))),
        );
        expect(nanErr).toBeInstanceOf(SmartTurnService.SmartTurnInvalidAudioError);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(baseDeps)),
);

it.live(
  "returns complete=false for low probability and typed errors on download/load failure",
  () =>
    Effect.gen(function* () {
      const low = yield* makeHarness({ bias: -3 });
      const result = yield* withService(low.layer, (s) => s.detectEndOfTurn(tone()));
      expect(result.complete).toBe(false);
      expect(result.probability).toBeLessThan(0.1);

      const failing = yield* makeHarness({ status: 503 });
      const dlErr = failError(yield* Effect.exit(withService(failing.layer, (s) => s.prepare)));
      expect(dlErr).toBeInstanceOf(SmartTurnService.SmartTurnModelDownloadError);

      const corrupt = yield* makeHarness({ bytes: Uint8Array.from([1, 2, 3, 4]) });
      const loadErr = failError(yield* Effect.exit(withService(corrupt.layer, (s) => s.prepare)));
      expect(isInferenceError(loadErr)).toBe(true);
      if (isInferenceError(loadErr)) expect(loadErr.stage).toBe("load");

      const gate = yield* Deferred.make<void>();
      const started = yield* Deferred.make<void>();
      const stalled = yield* makeHarness({ gate, started });
      yield* withService(stalled.layer, (service) =>
        Effect.gen(function* () {
          const first = yield* Effect.forkChild(Effect.exit(service.prepare));
          yield* Deferred.await(started);
          const queued = yield* Effect.forkChild(Effect.exit(service.prepare));
          yield* Effect.yieldNow;
          yield* service.release;
          expect(isInferenceError(failError(yield* Fiber.join(first)))).toBe(true);
          expect(isInferenceError(failError(yield* Fiber.join(queued)))).toBe(true);
          expect(stalled.requests).toHaveLength(1);
        }),
      );

      const timedOut = yield* makeHarness({
        gate: yield* Deferred.make<void>(),
        downloadTimeout: Duration.millis(25),
      });
      const timeoutErr = failError(
        yield* Effect.exit(withService(timedOut.layer, (s) => s.prepare)),
      );
      expect(timeoutErr).toBeInstanceOf(SmartTurnService.SmartTurnModelDownloadError);
    }).pipe(Effect.scoped, Effect.provide(baseDeps)),
);
