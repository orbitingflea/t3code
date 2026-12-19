// oxlint-disable effecttsgo/node-builtin-import -- walks session homes with the transcript reader's own node:fs calls.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { ServerSettings, UsageProviderKind } from "@t3tools/contracts";
import type { ProviderUsageScan, TranscriptUsageFormat } from "@t3tools/provider-core/server/usage";
import * as Effect from "effect/Effect";

import { listTranscriptFiles } from "../../usage/usageTranscriptReader.ts";
import { allowedUsageProviders, configuredPaths } from "./usageSourceConfig.ts";

export const USAGE_SESSION_HOMES_ENV = "T3CODE_USAGE_SESSION_HOMES_DIR";

// A root holds one private provider home per agent session:
// <root>/<session>/claude/projects, <root>/<session>/codex/{sessions,archived_sessions} and
// <root>/<session>/gemini/antigravity-cli/conversations.
const ANTIGRAVITY_CONVERSATIONS = ["gemini", "antigravity-cli", "conversations"];

const HOME_CONCURRENCY = 16;

type TranscriptLister = typeof listTranscriptFiles;

interface TranscriptDirectory {
  readonly dir: string;
  readonly transcriptDirs?: readonly string[];
  readonly fileName?: string;
  readonly refreshing?: true;
  readonly listFiles?: TranscriptLister;
}

interface TranscriptDirectories {
  readonly provider: UsageProviderKind;
  readonly format: TranscriptUsageFormat<unknown>;
  readonly directories: ReadonlyArray<TranscriptDirectory>;
}

const isDirectory = (path: string) =>
  NodeFSP.stat(path).then(
    (stats) => stats.isDirectory(),
    () => false,
  );

// Names starting with "." or "_" are the root's own bookkeeping, not sessions.
// Sorted so the first copy of a duplicate record is the same one on every scan.
async function listSessionHomes(root: string) {
  try {
    const entries = await NodeFSP.readdir(root, { withFileTypes: true });
    const homes = entries
      .filter((entry) => entry.isDirectory() && !/^[._]/.test(entry.name))
      .map((entry) => entry.name)
      .sort();
    return { homes, failed: false };
  } catch (error) {
    const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
    return { homes: [], failed: !missing };
  }
}

async function forEachSessionHome<A>(
  root: string,
  homes: ReadonlyArray<string>,
  subdirectories: ReadonlyArray<ReadonlyArray<string>>,
  read: (dir: string) => Promise<A>,
): Promise<ReadonlyArray<A>> {
  const dirs = homes.flatMap((home) =>
    subdirectories.map((subdirectory) => NodePath.join(root, home, ...subdirectory)),
  );
  const results: Array<A> = [];
  for (let start = 0; start < dirs.length; start += HOME_CONCURRENCY) {
    const batch = await Promise.all(
      dirs
        .slice(start, start + HOME_CONCURRENCY)
        .map(async (dir) => ((await isDirectory(dir)) ? [await read(dir)] : [])),
    );
    results.push(...batch.flat());
  }
  return results;
}

// One source per root: a deleted session home then keeps its saved history, which the scan
// cache retains for any file below a scanned directory.
const sessionHomeLister =
  (...subdirectories: ReadonlyArray<ReadonlyArray<string>>): TranscriptLister =>
  async (roots, sinceMs, options) => {
    const dirs: Array<string> = [];
    let failed = 0;
    for (const root of roots) {
      const listed = await listSessionHomes(root);
      if (listed.failed) failed += 1;
      for (const home of listed.homes) {
        for (const subdirectory of subdirectories) {
          dirs.push(NodePath.join(root, home, ...subdirectory));
        }
      }
    }
    const existing: Array<string> = [];
    for (let start = 0; start < dirs.length; start += HOME_CONCURRENCY) {
      const batch = await Promise.all(
        dirs
          .slice(start, start + HOME_CONCURRENCY)
          .map(async (dir) => ((await isDirectory(dir)) ? [dir] : [])),
      );
      existing.push(...batch.flat());
    }
    if (existing.length === 0) {
      return { files: [], walked: [], failedPaths: failed };
    }
    const listing = await listTranscriptFiles(existing, sinceMs, options);
    return {
      files: listing.files,
      walked: listing.walked,
      failedPaths: listing.failedPaths + failed,
    };
  };

const TRANSCRIPT_LISTERS = new Map<UsageProviderKind, TranscriptLister>([
  ["claude", sessionHomeLister(["claude", "projects"])],
  ["codex", sessionHomeLister(["codex", "sessions"], ["codex", "archived_sessions"])],
]);

const existingRoots = Effect.gen(function* () {
  const roots = yield* configuredPaths(USAGE_SESSION_HOMES_ENV);
  if (roots.length === 0) return roots;
  const existing = yield* Effect.forEach(roots, (root) => Effect.promise(() => isDirectory(root)), {
    concurrency: "unbounded",
  });
  return roots.filter((_, index) => existing[index]);
});

export const withSessionHomeSources = Effect.fn("sessionHomes.withSessionHomeSources")(function* (
  sources: ReadonlyArray<TranscriptDirectories>,
  settings: ServerSettings,
) {
  const roots = yield* existingRoots;
  if (roots.length === 0) return sources;
  const allowed = allowedUsageProviders(settings);
  return sources.map((source): TranscriptDirectories => {
    const listFiles = allowed.has(source.provider)
      ? TRANSCRIPT_LISTERS.get(source.provider)
      : undefined;
    if (listFiles === undefined) return source;
    return {
      ...source,
      directories: [...source.directories, ...roots.map((dir) => ({ dir, listFiles }))],
    };
  });
});

const realPath = (path: string) => NodeFSP.realpath(path).catch(() => path);

export const sessionHomeConversationDirs = Effect.gen(function* () {
  const roots = yield* existingRoots;
  const dirs = new Map<string, string>();
  if (roots.length === 0) return dirs;
  yield* Effect.promise(async () => {
    for (const configured of roots) {
      const root = await realPath(configured);
      const { homes } = await listSessionHomes(root);
      for (const dir of await forEachSessionHome(
        root,
        homes,
        [ANTIGRAVITY_CONVERSATIONS],
        realPath,
      ))
        dirs.set(dir, root);
    }
  });
  return dirs;
});

export function collapseSessionHomeScans(
  scans: ReadonlyArray<ProviderUsageScan>,
  roots: ReadonlyMap<string, string>,
): ReadonlyArray<ProviderUsageScan> {
  if (roots.size === 0) return scans;
  const collapsed: Array<ProviderUsageScan> = [];
  const byRoot = new Map<string, Array<ProviderUsageScan>>();
  for (const scan of scans) {
    const root = roots.get(scan.dir);
    if (root === undefined) {
      collapsed.push(scan);
      continue;
    }
    const members = byRoot.get(root);
    if (members === undefined) byRoot.set(root, [scan]);
    else members.push(scan);
  }
  for (const [dir, members] of byRoot) {
    const unread = members.find((scan) => scan.status !== undefined && scan.status !== "ok");
    collapsed.push({
      dir,
      files: members.flatMap((scan) => scan.files ?? []),
      status: unread?.status ?? "ok",
      ...(unread?.message === undefined ? {} : { message: unread.message }),
    });
  }
  return collapsed;
}
