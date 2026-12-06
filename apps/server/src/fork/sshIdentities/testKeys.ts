import * as Base64 from "effect/encoding/Base64";

function encodeWireChunk(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + bytes.byteLength);
  new DataView(out.buffer).setUint32(0, bytes.byteLength, false);
  out.set(bytes, 4);
  return out;
}

function encodeWireString(value: string): Uint8Array {
  return encodeWireChunk(new TextEncoder().encode(value));
}

function concatBytes(parts: ReadonlyArray<Uint8Array>): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

export function makeEd25519PublicKey(seedByte: number, comment?: string): string {
  const pubkey = new Uint8Array(32).fill(seedByte & 0xff);
  const blob = concatBytes([encodeWireString("ssh-ed25519"), encodeWireChunk(pubkey)]);
  const line = `ssh-ed25519 ${Base64.encode(blob)}`;
  return comment ? `${line} ${comment}` : line;
}

export function makeRsaPublicKey(seedByte: number, modulusBytes = 256, comment?: string): string {
  // e = 65537 (0x010001)
  const exponent = new Uint8Array([0x01, 0x00, 0x01]);
  // Positive RSA modulus with MSB set (requires leading 0x00 in RFC 4251 mpint).
  const modulus = new Uint8Array(modulusBytes + 1);
  modulus[0] = 0x00;
  modulus[1] = 0x80 | (seedByte & 0x7f);
  for (let i = 2; i < modulus.byteLength - 1; i += 1) {
    modulus[i] = (seedByte + i) & 0xff;
  }
  modulus[modulus.byteLength - 1] = 0x01;
  const blob = concatBytes([
    encodeWireString("ssh-rsa"),
    encodeWireChunk(exponent),
    encodeWireChunk(modulus),
  ]);
  const line = `ssh-rsa ${Base64.encode(blob)}`;
  return comment ? `${line} ${comment}` : line;
}

export function makeEcdsaPublicKey(
  curve: "nistp256" | "nistp384" | "nistp521",
  seedByte: number,
  comment?: string,
): string {
  const pointLength = curve === "nistp256" ? 65 : curve === "nistp384" ? 97 : 133;
  const point = new Uint8Array(pointLength);
  point[0] = 0x04;
  for (let i = 1; i < pointLength; i += 1) {
    point[i] = (seedByte + i) & 0xff;
  }
  const keyType = `ecdsa-sha2-${curve}`;
  const blob = concatBytes([
    encodeWireString(keyType),
    encodeWireString(curve),
    encodeWireChunk(point),
  ]);
  const line = `${keyType} ${Base64.encode(blob)}`;
  return comment ? `${line} ${comment}` : line;
}

export function makeSkEd25519PublicKey(seedByte: number, application = "ssh:"): string {
  const pubkey = new Uint8Array(32).fill(seedByte & 0xff);
  const blob = concatBytes([
    encodeWireString("sk-ssh-ed25519@openssh.com"),
    encodeWireChunk(pubkey),
    encodeWireString(application),
  ]);
  return `sk-ssh-ed25519@openssh.com ${Base64.encode(blob)} sk-ed25519@test`;
}

export function makeSkEcdsaPublicKey(seedByte: number, application = "ssh:"): string {
  const point = new Uint8Array(65);
  point[0] = 0x04;
  for (let i = 1; i < point.byteLength; i += 1) {
    point[i] = (seedByte + i) & 0xff;
  }
  const blob = concatBytes([
    encodeWireString("sk-ecdsa-sha2-nistp256@openssh.com"),
    encodeWireString("nistp256"),
    encodeWireChunk(point),
    encodeWireString(application),
  ]);
  return `sk-ecdsa-sha2-nistp256@openssh.com ${Base64.encode(blob)} sk-ecdsa@test`;
}

export function wrapAtColumn(input: string, width: number): string {
  const lines: Array<string> = [];
  for (let i = 0; i < input.length; i += width) {
    lines.push(input.slice(i, i + width));
  }
  return lines.join("\n");
}
