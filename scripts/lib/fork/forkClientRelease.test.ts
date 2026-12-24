// oxlint-disable effecttsgo/node-builtin-import -- Tests a standalone Node CI helper.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";

import {
  buildAndroidUpdateFeedManifest,
  parseApkSpecArg,
  validateRepositorySlug,
} from "./forkClientRelease.ts";

describe("forkClientRelease", () => {
  it("validates repository slugs and APK CLI specs", () => {
    expect(validateRepositorySlug("acme/t3code")).toBe("acme/t3code");
    expect(() => validateRepositorySlug("../bad")).toThrow();
    expect(parseApkSpecArg("com.example.app=1.0.0=42=/tmp/app.apk")).toEqual({
      packageName: "com.example.app",
      versionName: "1.0.0",
      versionCode: 42,
      apkPath: "/tmp/app.apk",
    });
    expect(() => parseApkSpecArg("com.example.app=1.0.0=0=/tmp/app.apk")).toThrow();
  });

  it("builds a feed manifest with sha256 digests and GitHub Release URLs", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-release-test-"));
    try {
      const mobileApk = NodePath.join(dir, "t3code-fork-mobile.apk");
      const bytes = Buffer.from("signed-mobile-apk");
      NodeFS.writeFileSync(mobileApk, bytes);

      const manifest = buildAndroidUpdateFeedManifest({
        repository: "acme/t3code",
        releaseTag: "v0.1.17-nightly.20261224.55",
        commitSha: "0123456789abcdef",
        updatedAt: "2026-12-24T00:00:00.000Z",
        apks: [
          {
            packageName: "com.t3tools.t3code.preview",
            versionName: "0.1.0",
            versionCode: 55,
            apkPath: mobileApk,
          },
        ],
      });

      expect(manifest.commitSha).toBe("0123456789abcdef");
      expect(manifest.apps["com.t3tools.t3code.preview"]).toEqual({
        versionName: "0.1.0",
        versionCode: 55,
        releaseTag: "v0.1.17-nightly.20261224.55",
        assetName: "t3code-fork-mobile.apk",
        downloadUrl:
          "https://github.com/acme/t3code/releases/download/v0.1.17-nightly.20261224.55/t3code-fork-mobile.apk",
        sha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
        sizeBytes: bytes.byteLength,
      });
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
