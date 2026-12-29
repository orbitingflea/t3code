import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { SshPublicKeyType, sshIdentityError, type SshPublicKeyRecord } from "./schema.ts";

const MAX_INPUT_CHARS = 16_384;
const MAX_LABEL_CHARS = 128;

const PRIVATE_KEY_MARKER =
  /----[- ](?:BEGIN|END)[A-Z0-9 ]*PRIVATE\s+KEY|PuTTY-User-Key-File|Private-(?:Lines|MAC|Hash):/;
/** Base64 of "openssh-key-v1", which starts every OpenSSH private key even without its header. */
const OPENSSH_PRIVATE_KEY_PREFIX = "b3BlbnNzaC1rZXktdjE";
/** Every SSH public key blob starts with a length below 2^8, so its base64 starts with "AAAA". */
const SECOND_KEY = /AAAA[A-Za-z0-9+/]{40}/;

const isPublicKeyType = Schema.is(SshPublicKeyType);
type PublicKeyType = typeof SshPublicKeyType.Type;

const EXPECTED_BLOB_FIELDS: Readonly<Record<PublicKeyType, number>> = {
  "ssh-ed25519": 2,
  "ssh-rsa": 3,
  "ecdsa-sha2-nistp256": 3,
  "ecdsa-sha2-nistp384": 3,
  "ecdsa-sha2-nistp521": 3,
  "sk-ssh-ed25519@openssh.com": 3,
  "sk-ecdsa-sha2-nistp256@openssh.com": 4,
};

export function sanitizeLabel(raw: string | null | undefined): string | null {
  const label = (raw ?? "").replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim();
  return label.slice(0, MAX_LABEL_CHARS) || null;
}

/** A key blob is a run of length-prefixed fields: its key type, then the key material. */
function isBlobOfType(keyType: PublicKeyType, bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fields: Array<Uint8Array> = [];
  let offset = 0;
  while (offset + 4 <= bytes.byteLength) {
    const end = offset + 4 + view.getUint32(offset);
    fields.push(bytes.subarray(offset + 4, end));
    offset = end;
  }
  return (
    offset === bytes.byteLength &&
    fields.length === EXPECTED_BLOB_FIELDS[keyType] &&
    new TextDecoder().decode(fields[0]) === keyType
  );
}

function decodeValidKeyBlob(keyType: PublicKeyType, keyData: string): Uint8Array | null {
  const blob = Base64.decode(keyData);
  if (
    Result.isFailure(blob) ||
    Base64.encode(blob.success) !== keyData ||
    !isBlobOfType(keyType, blob.success)
  ) {
    return null;
  }
  return blob.success;
}

const BASE64_CHUNK = /^[A-Za-z0-9+/=]+$/;

function expectedBlobByteLength(keyType: PublicKeyType, bytes: Uint8Array): number | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const expectedFields = EXPECTED_BLOB_FIELDS[keyType];
  let offset = 0;
  for (let field = 0; field < expectedFields; field += 1) {
    if (offset + 4 > bytes.byteLength) return null;
    offset += 4 + view.getUint32(offset);
    if (offset > bytes.byteLength) return null;
  }
  return offset;
}

function decodeBase64Prefix(candidate: string): Uint8Array | null {
  const padIndex = candidate.indexOf("=");
  const unpaddedEnd =
    padIndex === -1 ? candidate.length - (candidate.length % 4) : Math.floor(padIndex / 4) * 4;
  if (padIndex !== -1 && unpaddedEnd + 4 <= candidate.length) {
    const withPad = Base64.decode(candidate.slice(0, unpaddedEnd + 4));
    if (Result.isSuccess(withPad)) return withPad.success;
  }
  if (unpaddedEnd === 0) return null;
  const decoded = Base64.decode(candidate.slice(0, unpaddedEnd));
  return Result.isSuccess(decoded) ? decoded.success : null;
}

/** Joins terminal-wrapped base64 lines without gluing a newline-separated comment onto keyData. */
function splitKeyAndComment(keyType: PublicKeyType, rest: string) {
  const [, joinedKey = "", joinedComment = ""] =
    /^(\S+)([\s\S]*)$/.exec(rest.replace(/[\r\n]+/g, "")) ?? [];
  const joinedBlob = decodeValidKeyBlob(keyType, joinedKey);
  if (joinedBlob !== null) {
    return { keyData: joinedKey, blob: joinedBlob, comment: joinedComment };
  }

  const lines = rest.split(/\r\n?|\n/);
  const parts: Array<string> = [];
  const boundaries = new Map<number, { readonly index: number; readonly tail: string }>();
  let totalLength = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.length === 0) continue;
    const [, part = "", tail = ""] = /^(\S*)([\s\S]*)$/.exec(line) ?? [];
    if (part.length === 0 || !BASE64_CHUNK.test(part)) break;
    parts.push(part);
    totalLength += part.length;
    boundaries.set(totalLength, { index, tail });
    if (tail.length > 0) break;
  }

  const candidate = parts.join("");
  const decoded = decodeBase64Prefix(candidate);
  const expectedBytes = decoded === null ? null : expectedBlobByteLength(keyType, decoded);
  const expectedChars = expectedBytes === null ? null : Math.ceil(expectedBytes / 3) * 4;
  const boundary = expectedChars === null ? undefined : boundaries.get(expectedChars);
  if (boundary !== undefined && expectedChars !== null) {
    const keyData = candidate.slice(0, expectedChars);
    const blob = decodeValidKeyBlob(keyType, keyData);
    if (blob !== null) {
      return {
        keyData,
        blob,
        comment: [boundary.tail, ...lines.slice(boundary.index + 1)].join("\n"),
      };
    }
  }
  return { keyData: joinedKey, blob: null, comment: joinedComment };
}

export const parseAndValidateSshPublicKey = Effect.fn("ForkSshIdentities.parsePublicKey")(
  function* (raw: string) {
    if (raw.length > MAX_INPUT_CHARS) {
      return yield* sshIdentityError("invalid_public_key", "Public key input is too large.");
    }
    if (
      PRIVATE_KEY_MARKER.test(raw) ||
      raw.replace(/\s+/g, "").includes(OPENSSH_PRIVATE_KEY_PREFIX)
    ) {
      return yield* sshIdentityError(
        "private_key_rejected",
        "Private keys cannot be uploaded. Paste your public key (.pub) instead.",
      );
    }

    const [, keyType, rest = ""] = /^(\S+)\s+([\s\S]+)$/.exec(raw.trim()) ?? [];
    if (!isPublicKeyType(keyType)) {
      return yield* sshIdentityError(
        "invalid_public_key",
        "Invalid SSH public key. Provide a single OpenSSH public key without authorized_keys options.",
      );
    }

    const { keyData, blob, comment } = splitKeyAndComment(keyType, rest);
    if (SECOND_KEY.test(comment.replace(/[\r\n]+/g, ""))) {
      return yield* sshIdentityError(
        "invalid_public_key",
        "Invalid SSH public key. Provide a single OpenSSH public key without authorized_keys options.",
      );
    }
    if (blob === null) {
      return yield* sshIdentityError(
        "invalid_public_key",
        "SSH public key payload does not match its declared key type.",
      );
    }

    const digest = yield* Digest.Digest;
    const sha256 = yield* digest.digest(Digest.sha256, blob);
    return {
      keyType,
      keyData,
      fingerprint: `SHA256:${Base64.encode(sha256).replace(/=+$/u, "")}`,
      comment: sanitizeLabel(comment),
    } satisfies SshPublicKeyRecord;
  },
);
