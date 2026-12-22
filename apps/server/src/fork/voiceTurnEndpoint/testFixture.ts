const utf8 = new TextEncoder();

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

export function buildSyntheticSmartTurnOnnx(bias: number): Uint8Array {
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

export const makeToneSamples = (seconds = 0.5): Float32Array =>
  Float32Array.from(
    { length: Math.floor(seconds * 16_000) },
    (_, i) => 0.3 * Math.sin((2 * Math.PI * 440 * i) / 16_000),
  );
