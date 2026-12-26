import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  VOICE_TURN_ENDPOINT_DEFAULT_THRESHOLD,
  VoiceTurnEndpointResult,
} from "@t3tools/contracts/fork/voiceTurnEndpoint";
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
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../../config.ts";
import * as SpeechModelStore from "../../speech/SpeechModelStore.ts";
import * as SmartTurnService from "./SmartTurnService.ts";
import * as SmartTurnRuntime from "./smartTurnRuntime.ts";
import { buildSyntheticSmartTurnOnnx, makeToneSamples } from "./testFixture.ts";

const decodeResult = Schema.decodeUnknownSync(VoiceTurnEndpointResult);
const isInferenceError = Schema.is(SmartTurnService.SmartTurnInferenceError);
const baseDeps = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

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
    layer: SmartTurnService.makeLayer(serviceOptions).pipe(
      Layer.provideMerge(layerStore),
      Layer.provide(baseDeps),
    ),
  };
});

const withService = <A, E, LE>(
  layer: Layer.Layer<SmartTurnService.SmartTurnService, LE>,
  use: (service: SmartTurnService.SmartTurnService["Service"]) => Effect.Effect<A, E>,
) => SmartTurnService.SmartTurnService.pipe(Effect.flatMap(use), Effect.provide(layer));

it.live("acquires the model once and detects turns", () =>
  Effect.gen(function* () {
    expect(SmartTurnService.SMART_TURN_V3_MODEL.sha256).toHaveLength(64);
    const { requests, layer } = yield* makeHarness({ bias: 3 });
    yield* withService(layer, (service) =>
      Effect.gen(function* () {
        const [, first] = yield* Effect.all(
          [service.prepare, service.detectEndOfTurn(makeToneSamples())],
          {
            concurrency: "unbounded",
          },
        );
        expect(requests).toHaveLength(1);
        const parsed = decodeResult(first);
        expect(parsed.complete).toBe(true);
        expect(parsed.probability).toBeGreaterThan(0.9);
        expect(parsed.threshold).toBe(VOICE_TURN_ENDPOINT_DEFAULT_THRESHOLD);
        expect(parsed.inferenceMs).toBeGreaterThanOrEqual(0);

        expect((yield* service.detectEndOfTurn(makeToneSamples(0.25))).complete).toBe(true);
        expect(requests).toHaveLength(1);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(baseDeps)),
);

it.live(
  "returns complete=false for low probability and typed errors on download/load failure",
  () =>
    Effect.gen(function* () {
      const low = yield* makeHarness({ bias: -3 });
      const result = yield* withService(low.layer, (s) => s.detectEndOfTurn(makeToneSamples()));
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
      const outage = yield* makeHarness({ status: 503, gate, started });
      yield* withService(outage.layer, (service) =>
        Effect.gen(function* () {
          const first = yield* Effect.forkChild(Effect.exit(service.prepare));
          yield* Deferred.await(started);
          const joined = yield* Effect.forkChild(Effect.exit(service.prepare), {
            startImmediately: true,
          });
          yield* Deferred.succeed(gate, undefined);
          for (const caller of [first, joined]) {
            expect(failError(yield* Fiber.join(caller))).toBeInstanceOf(
              SmartTurnService.SmartTurnModelDownloadError,
            );
          }
          expect(outage.requests).toHaveLength(failing.requests.length);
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

it.live("shares a failed worker reload across queued predictions and lets a later call retry", () =>
  Effect.gen(function* () {
    const { layer } = yield* makeHarness();
    const started = Promise.withResolvers<void>();
    const queued = Promise.withResolvers<void>();
    const prediction = Promise.withResolvers<number>();
    let running = true;
    let waiting: number | undefined;
    using load = vi
      .spyOn(SmartTurnRuntime, "loadSmartTurnRuntime")
      .mockResolvedValueOnce({
        isRunning: () => {
          if (waiting !== undefined && ++waiting === 2) queued.resolve();
          return running;
        },
        predict: () => {
          waiting = 0;
          started.resolve();
          return prediction.promise;
        },
        dispose: () => Promise.resolve(),
      })
      .mockRejectedValue(new Error("Worker unavailable"));
    yield* withService(layer, (service) =>
      Effect.gen(function* () {
        const check = Effect.exit(service.detectEndOfTurn(makeToneSamples()));
        const first = yield* Effect.forkChild(check);
        yield* Effect.promise(() => started.promise);
        const second = yield* Effect.forkChild(check);
        const third = yield* Effect.forkChild(check);
        yield* Effect.promise(() => queued.promise);
        running = false;
        prediction.reject(new Error("Worker stopped"));
        expect(failError(yield* Fiber.join(first))).toMatchObject({ stage: "infer" });
        const failed = failError(yield* Fiber.join(second));
        expect(failed).toMatchObject({ stage: "load" });
        const other = failError(yield* Fiber.join(third));
        expect(load).toHaveBeenCalledTimes(2);
        expect(other).toBe(failed);
        expect(failError(yield* Effect.exit(service.prepare))).toMatchObject({ stage: "load" });
        expect(load).toHaveBeenCalledTimes(3);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(baseDeps)),
);
