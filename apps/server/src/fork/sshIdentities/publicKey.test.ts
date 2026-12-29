// oxlint-disable effecttsgo/node-builtin-import -- invokes ssh-keygen in a parity test to verify SHA256 fingerprint output.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Exit from "effect/Exit";

import { parseAndValidateSshPublicKey } from "./publicKey.ts";
import {
  makeEcdsaPublicKey,
  makeEd25519PublicKey,
  makeRsaPublicKey,
  makeSkEcdsaPublicKey,
  makeSkEd25519PublicKey,
  wrapAtColumn,
} from "./testKeys.ts";

const runParse = (raw: string) =>
  parseAndValidateSshPublicKey(raw).pipe(Effect.provide(NodeCrypto.layer));

describe("SSH public key validator", () => {
  it.effect("accepts all standard OpenSSH public key types", () =>
    Effect.gen(function* () {
      const cases = [
        { input: makeEd25519PublicKey(0x11, "alice@laptop"), keyType: "ssh-ed25519" },
        { input: makeRsaPublicKey(0x22, 256, "bob@workstation"), keyType: "ssh-rsa" },
        {
          input: makeEcdsaPublicKey("nistp256", 0x33, "p256@host"),
          keyType: "ecdsa-sha2-nistp256",
        },
        {
          input: makeEcdsaPublicKey("nistp384", 0x44, "p384@host"),
          keyType: "ecdsa-sha2-nistp384",
        },
        {
          input: makeEcdsaPublicKey("nistp521", 0x55, "p521@host"),
          keyType: "ecdsa-sha2-nistp521",
        },
        { input: makeSkEd25519PublicKey(0x66), keyType: "sk-ssh-ed25519@openssh.com" },
        { input: makeSkEcdsaPublicKey(0x77), keyType: "sk-ecdsa-sha2-nistp256@openssh.com" },
      ] as const;

      for (const testCase of cases) {
        const parsed = yield* runParse(testCase.input);
        expect(parsed.keyType).toBe(testCase.keyType);
        expect(parsed.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
        expect(parsed.comment).not.toBeNull();
      }
    }),
  );

  it.effect("matches ssh-keygen -lf SHA256 fingerprint for real OpenSSH keys", () =>
    Effect.gen(function* () {
      const probe = NodeChildProcess.spawnSync("ssh-keygen", ["-?"], { encoding: "utf8" });
      if (probe.error) {
        return;
      }

      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-ssh-fp-"));
      try {
        for (const keyArgs of [
          ["-t", "ed25519"],
          ["-t", "rsa", "-b", "2048"],
          ["-t", "ecdsa", "-b", "256"],
        ]) {
          const keyPath = NodePath.join(tempDir, `id_${keyArgs[1]}`);
          const gen = NodeChildProcess.spawnSync(
            "ssh-keygen",
            [...keyArgs, "-N", "", "-C", "parity@test", "-f", keyPath],
            { encoding: "utf8" },
          );
          expect(gen.status).toBe(0);

          const pubContent = NodeFS.readFileSync(`${keyPath}.pub`, "utf8");
          const fpOut = NodeChildProcess.spawnSync(
            "ssh-keygen",
            ["-lf", `${keyPath}.pub`, "-E", "sha256"],
            { encoding: "utf8" },
          );
          expect(fpOut.status).toBe(0);
          const expectedFingerprint = /SHA256:[A-Za-z0-9+/]+/.exec(fpOut.stdout)?.[0];
          expect(expectedFingerprint).toBeTruthy();

          const parsed = yield* runParse(pubContent);
          expect(parsed.fingerprint).toBe(expectedFingerprint);
          expect(parsed.comment).toBe("parity@test");
        }
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("handles terminal-wrapped multi-line public keys", () =>
    Effect.gen(function* () {
      const rsaKey = makeRsaPublicKey(0x2a, 256, "alice@workstation");
      const singleLine = yield* runParse(rsaKey);

      // Wrap mid-base64 across 64-column and 32-column lines (including blank lines and newline comments).
      for (const wrapped of [
        wrapAtColumn(rsaKey, 64).replaceAll("\n", "\r\n"),
        wrapAtColumn(rsaKey, 32),
        `${wrapAtColumn(makeRsaPublicKey(0x2a, 256), 32)}\nalice@workstation`,
      ]) {
        const parsedWrapped = yield* runParse(wrapped);
        expect(parsedWrapped.keyType).toBe(singleLine.keyType);
        expect(parsedWrapped.keyData).toBe(singleLine.keyData);
        expect(parsedWrapped.fingerprint).toBe(singleLine.fingerprint);
        expect(parsedWrapped.comment).toBe("alice@workstation");
      }

      // Wrap right after key type, including empty lines inside the wrapped payload.
      const edKey = makeEd25519PublicKey(0x42);
      const [keyType, keyData] = edKey.split(" ");
      for (const wrappedSegments of [
        `${keyType}\n${keyData!.slice(0, 30)}\n${keyData!.slice(30)} laptop`,
        `${keyType}\n${keyData!.slice(0, 30)}\n\n${keyData!.slice(30)} laptop`,
        `${keyType}\n${keyData!.slice(0, 30)}\n\n${keyData!.slice(30)}\nlaptop`,
      ]) {
        const parsedSegments = yield* runParse(wrappedSegments);
        expect(parsedSegments.keyType).toBe("ssh-ed25519");
        expect(parsedSegments.keyData).toBe(keyData);
        expect(parsedSegments.comment).toBe("laptop");
      }

      const comment = "frontend private key AAAA-team";
      expect((yield* runParse(`${edKey} ${comment}`)).comment).toBe(comment);

      // Newline-separated comment does not concatenate onto keyData.
      for (const [newlineSample, expectedComment] of [
        [`${keyType} ${keyData}\nalice@laptop`, "alice@laptop"],
        [`${keyType} ${keyData}\r\nlaptop`, "laptop"],
        [
          `${keyType}\n${keyData!.slice(0, 30)}\n${keyData!.slice(30)}\nalice@laptop`,
          "alice@laptop",
        ],
        [`${keyType} ${keyData}\na=b`, "a=b"],
        [`${keyType} ${keyData}\naaa=`, "aaa="],
      ] as const) {
        const parsed = yield* runParse(newlineSample);
        expect(parsed.keyType).toBe("ssh-ed25519");
        expect(parsed.keyData).toBe(keyData);
        expect(parsed.comment).toBe(expectedComment);
      }

      const ecKey = makeEcdsaPublicKey("nistp256", 0x33);
      const [ecType, ecData] = ecKey.split(" ");
      const splitPad = `${ecType}\n${ecData!.slice(0, -1)}\n${ecData!.slice(-1)}\nlaptop`;
      const parsedSplitPad = yield* runParse(splitPad);
      expect(parsedSplitPad.keyType).toBe("ecdsa-sha2-nistp256");
      expect(parsedSplitPad.keyData).toBe(ecData);
      expect(parsedSplitPad.comment).toBe("laptop");
    }),
  );

  it.effect("rejects private keys with private_key_rejected", () =>
    Effect.gen(function* () {
      const rawOpenSshPrivateKey = Base64.encode(
        new TextEncoder().encode("openssh-key-v1\0\0\0\0\x04none\0\0\0\x04none"),
      );
      const privateKeySamples = [
        "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU=\n-----END OPENSSH PRIVATE KEY-----",
        "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
        "-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIA==\n-----END EC PRIVATE KEY-----",
        "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIA==\n-----END PRIVATE KEY-----",
        "-----BEGIN ENCRYPTED PRIVATE KEY-----\nMIIFDjBABgkqhkiG9w0BBQ0wMzAb\n-----END ENCRYPTED PRIVATE KEY-----",
        "---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----\nP2/56wAAAi4AAAA3\n---- END SSH2 ENCRYPTED PRIVATE KEY ----",
        "PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none\nComment: test\nPublic-Lines: 1\nAAAAC3NzaC1lZDI1NTE5\nPrivate-Lines: 1\nAAAA\n",
        rawOpenSshPrivateKey,
        wrapAtColumn(rawOpenSshPrivateKey, 12),
        `ssh-ed25519 ${rawOpenSshPrivateKey} sneaky@host`,
      ];

      for (const sample of privateKeySamples) {
        const exit = yield* Effect.exit(runParse(sample));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(exit.cause.reasons[0]).toMatchObject({
            _tag: "Fail",
            error: { code: "private_key_rejected" },
          });
        }
      }
    }),
  );

  it.effect("rejects authorized_keys leading options, multi-key blocks, and wire mismatches", () =>
    Effect.gen(function* () {
      const validEd = makeEd25519PublicKey(0x19, "alice@host");
      const validRsa = makeRsaPublicKey(0x29, 256, "bob@host");
      const rsaBase64 = validRsa.split(" ")[1]!;
      const edBase64 = validEd.split(" ")[1]!;

      const invalidSamples = [
        `command="/bin/sh" ${validEd}`,
        `from="10.0.0.1",no-pty ${validEd}`,
        `restrict ${validEd}`,
        `environment="FOO=bar" ${validEd}`,
        `cert-authority ${validEd}`,
        // Multiple keys pasted together (with or without comments, or wrapped).
        `${validEd}\n${validRsa}`,
        `${makeEd25519PublicKey(0x19)}\n${validRsa}`,
        `${makeEd25519PublicKey(0x19)}\n${wrapAtColumn(validRsa, 24)}`,
        `${validEd}\ncommand="/bin/sh" ${validRsa}`,
        `${validEd}\n${validRsa.replace(" ", "\n")}`,
        // Wire-format key type mismatch.
        `ssh-ed25519 ${rsaBase64}`,
        `ssh-rsa ${edBase64}`,
        // Unsupported key type.
        `ssh-dss ${edBase64}`,
        // Truncated RSA blob missing its modulus (only keyType + exponent).
        `ssh-rsa ${rsaBase64.slice(0, 24)}`,
        // Truncated or trailing bytes in base64 payload.
        `ssh-ed25519 ${Base64.encode(new Uint8Array([0, 0, 0, 11, ...new TextEncoder().encode("ssh-ed25519"), 0, 0, 0, 32, ...new Uint8Array(33)]))}`,
        // Non-canonical base64 / garbage.
        "ssh-ed25519 not-valid-base64!!!",
        "",
        "   ",
      ];

      for (const sample of invalidSamples) {
        const exit = yield* Effect.exit(runParse(sample));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(exit.cause.reasons[0]).toMatchObject({
            _tag: "Fail",
            error: { code: "invalid_public_key" },
          });
        }
      }
    }),
  );
});
