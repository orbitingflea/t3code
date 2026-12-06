import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Result from "effect/Result";

import {
  ALLOWED_SSH_KEY_TYPES,
  sshIdentityError,
  type SshPublicKeyRecord,
  type SshPublicKeyType,
} from "./schema.ts";

const ALLOWED_KEY_TYPE_SET: ReadonlySet<string> = new Set(ALLOWED_SSH_KEY_TYPES);

const MAX_PUBLIC_KEY_INPUT_CHARS = 16_384;
const MAX_KEY_BLOB_BYTES = 16_384;
const MAX_COMMENT_CHARS = 128;
const MAX_LABEL_CHARS = 128;
const MIN_RSA_MODULUS_BYTES = 128;

const PEM_PRIVATE_KEY_PATTERN = /-----\s*(?:BEGIN|END)\s+[A-Z0-9 -]*PRIVATE KEY[A-Z0-9 -]*-----/i;
const SSH2_PRIVATE_KEY_PATTERN = /----\s*BEGIN\s+SSH2\s+(?:ENCRYPTED\s+)?PRIVATE\s+KEY\s*----/i;
const PUTTY_PRIVATE_KEY_PATTERN =
  /^\s*(?:PuTTY-User-Key-File-\d+:|Private-Lines:|Private-MAC:|Private-Hash:)/im;
const RAW_OPENSSH_PRIVATE_KEY_B64_PREFIX = "b3BlbnNzaC1rZXktdjE";
const OPENSSH_PRIVATE_KEY_MAGIC = new TextEncoder().encode("openssh-key-v1\0");

const BASE64_CHARS_ONLY = /^[A-Za-z0-9+/=]+$/;
const STRICT_CANONICAL_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const KEY_TYPE_TOKEN_IN_LINE =
  /(?:^|[ \t])(?:ssh-(?:ed25519|rsa|dss|ed448)|ecdsa-sha2-nistp(?:256|384|521)|sk-(?:ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com)(?:[ \t]|$)/;

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

const ECDSA_CURVE_PARAMS: Readonly<
  Record<
    "ecdsa-sha2-nistp256" | "ecdsa-sha2-nistp384" | "ecdsa-sha2-nistp521",
    { readonly curveName: string; readonly uncompressedPointBytes: number }
  >
> = {
  "ecdsa-sha2-nistp256": { curveName: "nistp256", uncompressedPointBytes: 65 },
  "ecdsa-sha2-nistp384": { curveName: "nistp384", uncompressedPointBytes: 97 },
  "ecdsa-sha2-nistp521": { curveName: "nistp521", uncompressedPointBytes: 133 },
};

function looksLikePrivateKey(raw: string): boolean {
  if (
    PEM_PRIVATE_KEY_PATTERN.test(raw) ||
    SSH2_PRIVATE_KEY_PATTERN.test(raw) ||
    PUTTY_PRIVATE_KEY_PATTERN.test(raw)
  ) {
    return true;
  }
  const compact = raw.replace(/\s+/g, "");
  return compact.includes(RAW_OPENSSH_PRIVATE_KEY_B64_PREFIX);
}

function startsWithOpenSshPrivateKeyMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < OPENSSH_PRIVATE_KEY_MAGIC.byteLength) return false;
  for (let i = 0; i < OPENSSH_PRIVATE_KEY_MAGIC.byteLength; i += 1) {
    if (bytes[i] !== OPENSSH_PRIVATE_KEY_MAGIC[i]) return false;
  }
  return true;
}

function decodeStrictBase64(candidate: string): Uint8Array | null {
  if (
    candidate.length === 0 ||
    candidate.length % 4 !== 0 ||
    !STRICT_CANONICAL_BASE64.test(candidate)
  ) {
    return null;
  }
  const decoded = Base64.decode(candidate);
  if (Result.isFailure(decoded)) return null;
  const bytes = decoded.success;
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_KEY_BLOB_BYTES) return null;
  // Re-encode to reject non-canonical padding bits.
  if (Base64.encode(bytes) !== candidate) return null;
  return bytes;
}

class WireReader {
  readonly #bytes: Uint8Array;
  readonly #view: DataView;
  #offset = 0;

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
    this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get remaining(): number {
    return this.#bytes.byteLength - this.#offset;
  }

  readBytes(): Uint8Array | null {
    if (this.remaining < 4) return null;
    const length = this.#view.getUint32(this.#offset, false);
    this.#offset += 4;
    if (length > this.remaining) return null;
    const slice = this.#bytes.subarray(this.#offset, this.#offset + length);
    this.#offset += length;
    return slice;
  }

  readUtf8String(): string | null {
    const raw = this.readBytes();
    if (raw === null) return null;
    try {
      return UTF8_DECODER.decode(raw);
    } catch {
      return null;
    }
  }
}

function isValidPositiveMpint(bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0) return false;
  const first = bytes[0]!;
  if ((first & 0x80) !== 0) return false;
  if (first === 0x00) {
    return bytes.byteLength >= 2 && (bytes[1]! & 0x80) !== 0;
  }
  return true;
}

function mpintEffectiveByteLength(bytes: Uint8Array): number {
  return bytes[0] === 0x00 ? bytes.byteLength - 1 : bytes.byteLength;
}

function isValidRsaExponent(bytes: Uint8Array): boolean {
  if (!isValidPositiveMpint(bytes)) return false;
  const last = bytes[bytes.byteLength - 1]!;
  if ((last & 1) === 0) return false;
  // Reject e === 1.
  if (bytes.byteLength === 1 && last < 3) return false;
  return true;
}

function isValidUncompressedEcPoint(bytes: Uint8Array, expectedLength: number): boolean {
  return bytes.byteLength === expectedLength && bytes[0] === 0x04;
}

function verifyWireFormat(keyType: SshPublicKeyType, bytes: Uint8Array): boolean {
  const reader = new WireReader(bytes);
  const wireKeyType = reader.readUtf8String();
  if (wireKeyType !== keyType) return false;

  switch (keyType) {
    case "ssh-ed25519": {
      const publicKey = reader.readBytes();
      return publicKey !== null && publicKey.byteLength === 32 && reader.remaining === 0;
    }
    case "ssh-rsa": {
      const exponent = reader.readBytes();
      const modulus = reader.readBytes();
      return (
        exponent !== null &&
        modulus !== null &&
        isValidRsaExponent(exponent) &&
        isValidPositiveMpint(modulus) &&
        mpintEffectiveByteLength(modulus) >= MIN_RSA_MODULUS_BYTES &&
        reader.remaining === 0
      );
    }
    case "ecdsa-sha2-nistp256":
    case "ecdsa-sha2-nistp384":
    case "ecdsa-sha2-nistp521": {
      const params = ECDSA_CURVE_PARAMS[keyType];
      const curve = reader.readUtf8String();
      const point = reader.readBytes();
      return (
        curve === params.curveName &&
        point !== null &&
        isValidUncompressedEcPoint(point, params.uncompressedPointBytes) &&
        reader.remaining === 0
      );
    }
    case "sk-ssh-ed25519@openssh.com": {
      const publicKey = reader.readBytes();
      const application = reader.readUtf8String();
      return (
        publicKey !== null &&
        publicKey.byteLength === 32 &&
        application !== null &&
        application.length > 0 &&
        reader.remaining === 0
      );
    }
    case "sk-ecdsa-sha2-nistp256@openssh.com": {
      const params = ECDSA_CURVE_PARAMS["ecdsa-sha2-nistp256"];
      const curve = reader.readUtf8String();
      const point = reader.readBytes();
      const application = reader.readUtf8String();
      return (
        curve === params.curveName &&
        point !== null &&
        isValidUncompressedEcPoint(point, params.uncompressedPointBytes) &&
        application !== null &&
        application.length > 0 &&
        reader.remaining === 0
      );
    }
  }
}

function isCompleteValidKeyBlob(keyType: SshPublicKeyType, base64Candidate: string): boolean {
  const bytes = decodeStrictBase64(base64Candidate);
  return bytes !== null && verifyWireFormat(keyType, bytes);
}

function sanitizeSingleLineText(raw: string | null | undefined, maxLength: number): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0) return null;
  return cleaned.slice(0, maxLength);
}

export function sanitizeLabel(raw: string | null | undefined): string | null {
  return sanitizeSingleLineText(raw, MAX_LABEL_CHARS);
}

interface ExtractedKeyParts {
  readonly keyType: SshPublicKeyType;
  readonly keyData: string;
  readonly comment: string | null;
}

function extractKeyParts(normalized: string): ExtractedKeyParts | null {
  const firstWhitespace = /[ \t\n]/.exec(normalized);
  if (firstWhitespace === null || firstWhitespace.index <= 0) return null;

  const firstToken = normalized.slice(0, firstWhitespace.index);
  if (!ALLOWED_KEY_TYPE_SET.has(firstToken)) return null;
  const keyType = firstToken as SshPublicKeyType;

  const remainder = normalized.slice(firstWhitespace.index).replace(/^[ \t\n]+/, "");
  if (remainder.length === 0) return null;

  const lines = remainder.split("\n");
  const base64Parts: Array<string> = [];
  const commentParts: Array<string> = [];
  let inComment = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmedLine = line.trim();
    if (trimmedLine.length === 0) {
      return null;
    }

    // Reject pasted multi-key blocks (a second OpenSSH key starting on a later line).
    if (i > 0 && KEY_TYPE_TOKEN_IN_LINE.test(trimmedLine)) {
      return null;
    }

    if (inComment) {
      commentParts.push(trimmedLine);
      continue;
    }

    const spaceMatch = /[ \t]/.exec(line);
    if (spaceMatch !== null) {
      const beforeSpace = line.slice(0, spaceMatch.index);
      if (beforeSpace.length > 0) {
        if (!BASE64_CHARS_ONLY.test(beforeSpace)) return null;
        base64Parts.push(beforeSpace);
      } else if (base64Parts.length === 0) {
        return null;
      }
      const afterSpace = line.slice(spaceMatch.index).trim();
      if (afterSpace.length > 0) {
        commentParts.push(afterSpace);
      }
      inComment = true;
      continue;
    }

    if (BASE64_CHARS_ONLY.test(line)) {
      const currentBase64 = base64Parts.join("");
      if (
        currentBase64.length > 0 &&
        isCompleteValidKeyBlob(keyType, currentBase64) &&
        !isCompleteValidKeyBlob(keyType, currentBase64 + line)
      ) {
        commentParts.push(line);
        inComment = true;
      } else {
        base64Parts.push(line);
      }
      continue;
    }

    if (base64Parts.length === 0) {
      return null;
    }
    commentParts.push(trimmedLine);
    inComment = true;
  }

  const keyData = base64Parts.join("");
  if (keyData.length === 0) return null;

  const comment = sanitizeSingleLineText(commentParts.join(" "), MAX_COMMENT_CHARS);
  return { keyType, keyData, comment };
}

export const parseAndValidateSshPublicKey = Effect.fn("ForkSshIdentities.parsePublicKey")(
  function* (raw: string) {
    if (typeof raw !== "string") {
      return yield* sshIdentityError("invalid_public_key", "Public key must be a string.");
    }
    if (raw.length > MAX_PUBLIC_KEY_INPUT_CHARS) {
      return yield* sshIdentityError("invalid_public_key", "Public key input is too large.");
    }
    if (looksLikePrivateKey(raw)) {
      return yield* sshIdentityError(
        "private_key_rejected",
        "Private keys cannot be uploaded. Paste your public key (.pub) instead.",
      );
    }

    const normalized = raw.replace(/\r\n?/g, "\n").trim();
    if (normalized.length === 0 || CONTROL_CHAR_PATTERN.test(normalized)) {
      return yield* sshIdentityError("invalid_public_key", "Invalid SSH public key.");
    }

    const parts = extractKeyParts(normalized);
    if (parts === null) {
      return yield* sshIdentityError(
        "invalid_public_key",
        "Invalid SSH public key. Provide a single OpenSSH public key without authorized_keys options.",
      );
    }

    const bytes = decodeStrictBase64(parts.keyData);
    if (bytes === null) {
      return yield* sshIdentityError("invalid_public_key", "Invalid SSH public key encoding.");
    }

    if (startsWithOpenSshPrivateKeyMagic(bytes)) {
      return yield* sshIdentityError(
        "private_key_rejected",
        "Private keys cannot be uploaded. Paste your public key (.pub) instead.",
      );
    }

    if (!verifyWireFormat(parts.keyType, bytes)) {
      return yield* sshIdentityError(
        "invalid_public_key",
        "SSH public key payload does not match its declared key type.",
      );
    }

    const digest = yield* Digest.Digest;
    const sha256 = yield* digest.digest(Digest.sha256, bytes);
    const fingerprint = `SHA256:${Base64.encode(sha256).replace(/=+$/u, "")}`;

    return {
      keyType: parts.keyType,
      keyData: parts.keyData,
      fingerprint,
      comment: parts.comment,
    } satisfies SshPublicKeyRecord;
  },
);
