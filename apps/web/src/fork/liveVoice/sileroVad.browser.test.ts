import { describe, expect, it, vi } from "vite-plus/test";

import { createSileroVadClient, type SileroVadFrame } from "./sileroVadClient";

function encodeVarint(value: number): number[] {
  const bytes: number[] = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return bytes;
}

function fieldVarint(fieldNumber: number, value: number): Uint8Array {
  return Uint8Array.from([...encodeVarint((fieldNumber << 3) | 0), ...encodeVarint(value)]);
}

function fieldBytes(fieldNumber: number, payload: Uint8Array): Uint8Array {
  return Uint8Array.from([
    ...encodeVarint((fieldNumber << 3) | 2),
    ...encodeVarint(payload.length),
    ...payload,
  ]);
}

function fieldString(fieldNumber: number, value: string): Uint8Array {
  return fieldBytes(fieldNumber, new TextEncoder().encode(value));
}

function concatBytes(parts: ReadonlyArray<Uint8Array>): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function valueInfoTensor(name: string, elemType: number, dims: ReadonlyArray<number>): Uint8Array {
  const dimMessages = dims.map((dim) => fieldBytes(1, fieldVarint(1, dim)));
  const shape = fieldBytes(2, concatBytes(dimMessages));
  const tensorType = concatBytes([fieldVarint(1, elemType), shape]);
  const typeProto = fieldBytes(1, tensorType);
  return concatBytes([fieldString(1, name), fieldBytes(2, typeProto)]);
}

/**
 * Minimal valid ONNX v7 / opset 13 model matching Silero VAD v5's tensor contract with stateful carry-over:
 * inputs:  input [1, 576] float32, state [2, 1, 128] float32, sr [] int64
 * outputs: output [1, 1] float32 = ReduceMean(Abs(input)) + ReduceMean(state)
 *          stateN [2, 1, 128] float32 = state + ReduceMean(Abs(input))
 */
function buildSyntheticSileroContractOnnx(): Uint8Array {
  const FLOAT = 1;
  const INT64 = 7;

  const keepdimsOneAttr = concatBytes([
    fieldString(1, "keepdims"),
    fieldVarint(3, 1),
    fieldVarint(20, 2), // AttributeProto.INT
  ]);
  const keepdimsZeroAttr = concatBytes([
    fieldString(1, "keepdims"),
    fieldVarint(3, 0),
    fieldVarint(20, 2), // AttributeProto.INT
  ]);
  const absNode = concatBytes([
    fieldString(1, "input"),
    fieldString(2, "abs_in"),
    fieldString(4, "Abs"),
  ]);
  const inputMeanNode = concatBytes([
    fieldString(1, "abs_in"),
    fieldString(2, "input_mean"),
    fieldString(4, "ReduceMean"),
    fieldBytes(5, keepdimsOneAttr),
  ]);
  const stateMeanNode = concatBytes([
    fieldString(1, "state"),
    fieldString(2, "state_mean"),
    fieldString(4, "ReduceMean"),
    fieldBytes(5, keepdimsZeroAttr),
  ]);
  const outputAddNode = concatBytes([
    fieldString(1, "input_mean"),
    fieldString(1, "state_mean"),
    fieldString(2, "output"),
    fieldString(4, "Add"),
  ]);
  const stateAddNode = concatBytes([
    fieldString(1, "state"),
    fieldString(1, "input_mean"),
    fieldString(2, "stateN"),
    fieldString(4, "Add"),
  ]);

  const graph = concatBytes([
    fieldBytes(1, absNode),
    fieldBytes(1, inputMeanNode),
    fieldBytes(1, stateMeanNode),
    fieldBytes(1, outputAddNode),
    fieldBytes(1, stateAddNode),
    fieldString(2, "synthetic_silero_vad"),
    fieldBytes(11, valueInfoTensor("input", FLOAT, [1, 576])),
    fieldBytes(11, valueInfoTensor("state", FLOAT, [2, 1, 128])),
    fieldBytes(11, valueInfoTensor("sr", INT64, [])),
    fieldBytes(12, valueInfoTensor("output", FLOAT, [1, 1])),
    fieldBytes(12, valueInfoTensor("stateN", FLOAT, [2, 1, 128])),
  ]);

  const opsetImport = concatBytes([fieldString(1, ""), fieldVarint(2, 13)]);
  return concatBytes([
    fieldVarint(1, 7), // ir_version = 7
    fieldBytes(7, graph),
    fieldBytes(8, opsetImport),
  ]);
}

function filled(length: number, value: number): Float32Array {
  const out = new Float32Array(length);
  out.fill(value);
  return out;
}

describe("sileroVadClient (browser worker + onnxruntime-web WASM)", () => {
  it("frames PCM into 512-sample windows, carries context + RNN state, and drops pre-reset frames", async () => {
    const received: SileroVadFrame[] = [];
    const errors: string[] = [];

    const waitForCount = (expected: number) =>
      vi.waitFor(() => {
        expect(received.length).toBeGreaterThanOrEqual(expected);
      });

    const client = await createSileroVadClient({
      modelBytes: buildSyntheticSileroContractOnnx(),
      onFrames: (frames) => {
        received.push(...frames);
      },
      onError: (message) => {
        errors.push(message);
      },
    });

    try {
      // Partial chunk (< 512 samples) buffers cleanly without emitting.
      client.feedPcm(filled(300, 0));

      // Remainder of frame 1 (212 zeros) + frame 2 (512 samples of 0.2) emits 2 frames.
      const chunk2 = new Float32Array(212 + 512);
      chunk2.fill(0.2, 212);
      client.feedPcm(chunk2);
      await waitForCount(2);

      const coldMean = (512 * 0.2) / 576;
      expect(received[0]!.pcm.length).toBe(512);
      expect(received[0]!.speechProbability).toBeCloseTo(0, 5);
      // Frame 2: 64 zero context + 512 samples of 0.2, initial state=0 -> coldMean.
      expect(received[1]!.speechProbability).toBeCloseTo(coldMean, 4);

      // Frame 3 carries 64-sample context (0.2) AND previous state (coldMean) -> 0.2 + coldMean.
      client.feedPcm(filled(512, 0.2));
      await waitForCount(3);
      expect(received[2]!.speechProbability).toBeCloseTo(0.2 + coldMean, 4);

      // Queued audio before reset() must not leak into post-reset results.
      client.feedPcm(filled(512, 0.9));
      client.reset();
      client.feedPcm(filled(512, 0.2));
      await waitForCount(4);
      expect(received).toHaveLength(4);
      expect(received[3]!.pcm[0]).toBeCloseTo(0.2, 5);
      expect(received[3]!.speechProbability).toBeCloseTo(coldMean, 4);
      expect(errors).toEqual([]);
    } finally {
      client.dispose();
    }
  });

  it("rejects initialization cleanly on invalid ONNX bytes", async () => {
    await expect(
      createSileroVadClient({
        modelBytes: Uint8Array.from([1, 2, 3, 4]),
        onFrames: () => {},
        onError: () => {},
      }),
    ).rejects.toThrow(/Failed to initialize Silero VAD/);
  });
});
