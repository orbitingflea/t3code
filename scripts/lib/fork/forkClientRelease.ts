// oxlint-disable effecttsgo/node-builtin-import -- Standalone CI helper invoked directly by Node without an Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const GITHUB_SLUG_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u;

export interface AndroidApkSpec {
  readonly packageName: string;
  readonly versionName: string;
  readonly versionCode: number;
  readonly apkPath: string;
}

export interface AndroidAppReleaseEntry {
  readonly versionName: string;
  readonly versionCode: number;
  readonly releaseTag: string;
  readonly assetName: string;
  readonly downloadUrl: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface AndroidUpdateFeedManifest {
  readonly schemaVersion: 1;
  readonly updatedAt: string;
  readonly commitSha?: string;
  readonly apps: Record<string, AndroidAppReleaseEntry>;
}

export function validateRepositorySlug(repository: string): string {
  const trimmed = repository.trim();
  const [owner, repo] = trimmed.split("/");
  if (
    !GITHUB_SLUG_PATTERN.test(trimmed) ||
    owner === "." ||
    owner === ".." ||
    repo === "." ||
    repo === ".."
  ) {
    throw new Error(`Invalid GitHub repository slug: ${repository}`);
  }
  return trimmed;
}

export function parseApkSpecArg(raw: string): AndroidApkSpec {
  const parts = raw.split("=");
  if (parts.length !== 4) {
    throw new Error(
      `Expected --apk <packageName>=<versionName>=<versionCode>=<apkPath>, got: ${raw}`,
    );
  }
  const [packageName, versionName, rawVersionCode, apkPath] = parts as [
    string,
    string,
    string,
    string,
  ];
  const versionCode = Number(rawVersionCode);
  if (
    !packageName.trim() ||
    !versionName.trim() ||
    !Number.isInteger(versionCode) ||
    versionCode <= 0 ||
    !apkPath.trim()
  ) {
    throw new Error(`Invalid --apk specification: ${raw}`);
  }
  return {
    packageName: packageName.trim(),
    versionName: versionName.trim(),
    versionCode,
    apkPath: apkPath.trim(),
  };
}

export function buildAndroidUpdateFeedManifest(input: {
  readonly repository: string;
  readonly releaseTag: string;
  readonly commitSha?: string;
  readonly updatedAt: string;
  readonly apks: ReadonlyArray<AndroidApkSpec>;
}): AndroidUpdateFeedManifest {
  const repository = validateRepositorySlug(input.repository);
  const releaseTag = input.releaseTag.trim();
  const updatedAt = input.updatedAt.trim();
  if (!releaseTag) {
    throw new Error("releaseTag must be non-empty.");
  }
  if (!updatedAt) {
    throw new Error("updatedAt must be non-empty.");
  }
  if (input.apks.length === 0) {
    throw new Error("At least one APK is required.");
  }

  const apps: Record<string, AndroidAppReleaseEntry> = {};
  for (const spec of input.apks) {
    const bytes = NodeFS.readFileSync(spec.apkPath);
    if (bytes.byteLength <= 0) {
      throw new Error(`APK file is empty: ${spec.apkPath}`);
    }
    const sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
    const assetName = NodePath.basename(spec.apkPath);
    apps[spec.packageName] = {
      versionName: spec.versionName,
      versionCode: spec.versionCode,
      releaseTag,
      assetName,
      downloadUrl: `https://github.com/${repository}/releases/download/${encodeURIComponent(releaseTag)}/${encodeURIComponent(assetName)}`,
      sha256,
      sizeBytes: bytes.byteLength,
    };
  }

  const commitSha = input.commitSha?.trim();
  return {
    schemaVersion: 1,
    updatedAt,
    ...(commitSha ? { commitSha } : {}),
    apps,
  };
}

function runCli(): void {
  const { values } = NodeUtil.parseArgs({
    options: {
      repository: { type: "string" },
      "release-tag": { type: "string" },
      "commit-sha": { type: "string" },
      "updated-at": { type: "string" },
      output: { type: "string" },
      apk: { type: "string", multiple: true },
    },
  });

  const repository = values.repository;
  const releaseTag = values["release-tag"];
  const updatedAt = values["updated-at"];
  const outputPath = values.output;
  const rawApks = values.apk ?? [];

  if (!repository || !releaseTag || !updatedAt || !outputPath || rawApks.length === 0) {
    throw new Error(
      "Usage: forkClientRelease.ts --repository <owner/repo> --release-tag <tag> --updated-at <iso> --output <file> --apk <pkg>=<verName>=<verCode>=<path> [--commit-sha <sha>]",
    );
  }

  const manifest = buildAndroidUpdateFeedManifest({
    repository,
    releaseTag,
    updatedAt,
    ...(values["commit-sha"] ? { commitSha: values["commit-sha"] } : {}),
    apks: rawApks.map(parseApkSpecArg),
  });

  NodeFS.mkdirSync(NodePath.dirname(NodePath.resolve(outputPath)), { recursive: true });
  NodeFS.writeFileSync(outputPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

if (import.meta.main) {
  runCli();
}
