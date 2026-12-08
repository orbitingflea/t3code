// @effect-diagnostics nodeBuiltinImport:off -- concurrent withFileTypes walk, ctimeMs fingerprinting, and SHA-256 walk signatures require Node built-ins.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { UsageRecord } from "@t3tools/provider-core/server/usage";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";

import {
  MODEL_IDS,
  readDatabase,
  rememberModel,
  withRateModel,
  type CachedDatabase,
  type UsageCandidate,
} from "../../provider/Drivers/antigravityUsageReader.ts";
import { projectScanFileRecords, timestampBounds } from "./diskCache.ts";

const WALK_CONCURRENCY = 16;
const STAT_CONCURRENCY = 32;
const DB_READ_CONCURRENCY = 8;

const MODEL_TABLE_HASH = NodeCrypto.createHash("sha256")
  .update(
    JSON.stringify(
      Object.entries(MODEL_IDS).sort(([left], [right]) => Number(left) - Number(right)),
    ),
  )
  .digest("hex");

interface WalkFileItem {
  readonly kind: "file";
  readonly root: string;
  readonly path: string;
  readonly hasWal: boolean;
}

interface WalkDirErrorItem {
  readonly kind: "dirError";
  readonly path: string;
}

type WalkItem = WalkFileItem | WalkDirErrorItem;

interface WalkOutput {
  readonly items: readonly WalkItem[];
  readonly missingRoots: ReadonlySet<string>;
}

interface ProbedFile {
  readonly canonical: string | null;
  readonly mtimeMs: number;
  readonly fingerprint: string | null;
}

export interface ResolvedUsageFile {
  readonly root: string;
  readonly path: string;
  readonly records: readonly UsageRecord[];
  readonly minTimestampMs: number;
  readonly maxTimestampMs: number;
}

export interface FastReadResult {
  readonly walkSignature: string;
  readonly missingRoots: ReadonlySet<string>;
  readonly files: readonly ResolvedUsageFile[];
  readonly errors: readonly string[];
  readonly cacheChanged: boolean;
  readonly memoized: boolean;
  readonly skippedByCaller: boolean;
  readonly stats: {
    readonly filesFound: number;
    readonly cacheHits: number;
    readonly cacheMisses: number;
  };
}

function isErrnoWithCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function isUnknownDirentType(entry: NodeFS.Dirent): boolean {
  return (
    !entry.isFile() &&
    !entry.isDirectory() &&
    !entry.isSymbolicLink() &&
    !entry.isBlockDevice() &&
    !entry.isCharacterDevice() &&
    !entry.isFIFO() &&
    !entry.isSocket()
  );
}

async function mapBounded<Input, Output>(
  items: readonly Input[],
  concurrency: number,
  worker: (item: Input, index: number) => Promise<Output>,
): Promise<Output[]> {
  if (items.length === 0) return [];
  const results = new Array<Output>(items.length);
  let nextIndex = 0;
  const count = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (true) {
        const index = nextIndex;
        if (index >= items.length) return;
        nextIndex = index + 1;
        results[index] = await worker(items[index]!, index);
      }
    }),
  );
  return results;
}

/**
 * Walks all roots with bounded directory concurrency while preserving exact
 * localeCompare DFS order (matching upstream antigravityUsageReader.ts).
 */
async function walkRootsConcurrently(roots: readonly string[]): Promise<WalkOutput> {
  const missingRoots = new Set<string>();
  let active = 0;
  const waiting: Array<() => void> = [];
  const acquire = async () => {
    if (active < WALK_CONCURRENCY) {
      active += 1;
      return;
    }
    await new Promise<void>((resolve) => waiting.push(resolve));
  };
  const release = () => {
    const next = waiting.shift();
    if (next === undefined) active -= 1;
    else next();
  };

  const walkDir = async (directory: string, root: string, isRoot: boolean): Promise<WalkItem[]> => {
    await acquire();
    let entries: NodeFS.Dirent[];
    try {
      entries = await NodeFSP.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (isErrnoWithCode(error, "ENOENT")) {
        if (isRoot) missingRoots.add(root);
        return [];
      }
      return [{ kind: "dirError", path: directory }];
    } finally {
      // Release before recursing into subdirectories so deep trees cannot deadlock.
      release();
    }

    entries.sort((left, right) => left.name.localeCompare(right.name));
    const entryNames = new Set(entries.map((entry) => entry.name));

    const branches = await Promise.all(
      entries.map(async (entry): Promise<WalkItem[]> => {
        const childPath = NodePath.join(directory, entry.name);
        if (entry.isSymbolicLink()) return [];
        if (entry.isDirectory()) return walkDir(childPath, root, false);
        if (entry.isFile()) {
          return entry.name.endsWith(".db")
            ? [
                {
                  kind: "file",
                  root,
                  path: childPath,
                  hasWal: entryNames.has(`${entry.name}-wal`),
                },
              ]
            : [];
        }
        if (!isUnknownDirentType(entry)) return [];

        // DT_UNKNOWN fallback for filesystems that do not populate d_type.
        try {
          const stats = await NodeFSP.lstat(childPath);
          if (stats.isSymbolicLink()) return [];
          if (stats.isDirectory()) return walkDir(childPath, root, false);
          if (stats.isFile() && entry.name.endsWith(".db")) {
            return [
              {
                kind: "file",
                root,
                path: childPath,
                hasWal: entryNames.has(`${entry.name}-wal`),
              },
            ];
          }
          return [];
        } catch {
          return entry.name.endsWith(".db")
            ? [
                {
                  kind: "file",
                  root,
                  path: childPath,
                  hasWal: entryNames.has(`${entry.name}-wal`),
                },
              ]
            : [];
        }
      }),
    );

    const flat: WalkItem[] = [];
    for (const branch of branches) {
      for (const item of branch) flat.push(item);
    }
    return flat;
  };

  const perRoot = await Promise.all(roots.map((root) => walkDir(root, root, true)));
  const items: WalkItem[] = [];
  for (const branch of perRoot) {
    for (const item of branch) items.push(item);
  }
  return { items, missingRoots };
}

function statPart(stat: NodeFS.Stats): string {
  return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

async function probeFilesConcurrently(files: readonly WalkFileItem[]): Promise<ProbedFile[]> {
  return mapBounded(files, STAT_CONCURRENCY, async (file): Promise<ProbedFile> => {
    let canonical: string;
    try {
      canonical = await NodeFSP.realpath(file.path);
    } catch {
      return { canonical: null, mtimeMs: 0, fingerprint: null };
    }
    let mainStat: NodeFS.Stats;
    try {
      mainStat = await NodeFSP.stat(file.path);
    } catch {
      return { canonical, mtimeMs: 0, fingerprint: null };
    }
    let walPart = "-";
    if (file.hasWal) {
      try {
        const walStat = await NodeFSP.stat(`${file.path}-wal`);
        // An empty 0-byte -wal file holds zero WAL frames and is often touched by read-only opens.
        if (walStat.size > 0) walPart = statPart(walStat);
      } catch {
        walPart = "-";
      }
    }
    return {
      canonical,
      mtimeMs: mainStat.mtimeMs,
      fingerprint: `${statPart(mainStat)}/${walPart}`,
    };
  });
}

const resolveCandidates = Effect.fnUntraced(function* (
  pending: readonly {
    readonly root: string;
    readonly path: string;
    readonly data: NonNullable<CachedDatabase["data"]>;
  }[],
) {
  const models = new Map<number, string | null>();
  for (const { data } of pending) {
    for (const [id, model] of data.models) {
      rememberModel(models, id, model);
    }
  }

  const identities = new Map<string, number>();
  const groups: Array<
    UsageCandidate & { parent: number; size: number; owner: number; fileIndex: number }
  > = [];

  const find = (index: number): number => {
    let root = index;
    while (groups[root]!.parent !== root) root = groups[root]!.parent;
    while (index !== root) {
      const parent = groups[index]!.parent;
      groups[index]!.parent = root;
      index = parent;
    }
    return root;
  };

  const merge = (left: number, right: number): number => {
    let a = find(left);
    let b = find(right);
    if (a === b) return a;
    if (groups[a]!.size < groups[b]!.size) [a, b] = [b, a];
    const target = groups[a]!;
    const source = groups[b]!;
    const first = target.owner < source.owner ? target : source;
    const bestModel =
      source.modelQuality === target.modelQuality
        ? first
        : source.modelQuality > target.modelQuality
          ? source
          : target;
    const bestTime =
      source.timestampQuality > target.timestampQuality ||
      (source.timestampQuality === target.timestampQuality &&
        source.record.timestampMs < target.record.timestampMs)
        ? source
        : target;
    const x = target.record.totals;
    const y = source.record.totals;
    target.record = {
      ...first.record,
      model: bestModel.record.model,
      timestampMs: bestTime.record.timestampMs,
      totals: {
        uncachedInputTokens: Math.max(x.uncachedInputTokens, y.uncachedInputTokens),
        cachedInputTokens: Math.max(x.cachedInputTokens, y.cachedInputTokens),
        cacheCreationTokens: Math.max(x.cacheCreationTokens, y.cacheCreationTokens),
        outputTokens: Math.max(x.outputTokens, y.outputTokens),
        reasoningTokens: Math.max(x.reasoningTokens, y.reasoningTokens),
      },
    };
    target.timestampQuality = bestTime.timestampQuality;
    target.modelQuality = bestModel.modelQuality;
    target.owner = first.owner;
    target.fileIndex = first.fileIndex;
    target.size += source.size;
    source.parent = a;
    return a;
  };

  const append = (candidate: UsageCandidate, fileIndex: number) => {
    const index = groups.length;
    groups.push({ ...candidate, parent: index, size: 1, owner: index, fileIndex });
    for (const key of candidate.keys) {
      const existing = identities.get(key);
      if (existing !== undefined) merge(index, existing);
      identities.set(key, index);
    }
  };

  for (const [fileIndex, { data }] of pending.entries()) {
    for (const [index, candidate] of data.candidates.entries()) {
      const learned = models.get(candidate.modelId);
      const fallback = learned === null ? undefined : MODEL_IDS[candidate.modelId];
      const model =
        (candidate.modelQuality === 4 ? candidate.record.model : "") ||
        learned ||
        fallback ||
        candidate.record.model ||
        (candidate.modelId > 0 ? `antigravity-model-${candidate.modelId}` : "antigravity-unknown");
      append(
        {
          ...candidate,
          record: { ...candidate.record, model },
          modelQuality:
            candidate.modelQuality === 4 ? 4 : learned ? 3 : fallback ? 2 : candidate.modelQuality,
        },
        fileIndex,
      );
      if (index % 256 === 255) yield* Effect.yieldNow;
    }
  }

  const buckets: UsageRecord[][] = pending.map(() => []);
  for (const [index, group] of groups.entries()) {
    if (group.parent === index) {
      buckets[group.fileIndex]!.push(withRateModel(group.record));
    }
  }

  return pending.map(({ root, path }, fileIndex): ResolvedUsageFile => {
    const records = buckets[fileIndex]!;
    const { minTimestampMs, maxTimestampMs } = timestampBounds(records);
    return { root, path, records, minTimestampMs, maxTimestampMs };
  });
});

interface MemoizedResolution {
  readonly walkSignature: string;
  readonly files: readonly ResolvedUsageFile[];
  readonly errors: readonly string[];
}

export function makeFastAntigravityReader() {
  let lastResolved: MemoizedResolution | null = null;

  const readUnfiltered = Effect.fnUntraced(function* (
    roots: readonly string[],
    dbCache: Map<string, CachedDatabase>,
    options?: {
      readonly canSkipResolve?: (
        walkSignature: string,
        missingRoots: ReadonlySet<string>,
      ) => boolean;
    },
  ): Effect.fn.Return<FastReadResult> {
    const { items, missingRoots } = yield* Effect.promise(() => walkRootsConcurrently(roots));
    const fileItems: WalkFileItem[] = [];
    const fileItemIndexByWalkIndex = new Map<number, number>();
    for (const [walkIndex, item] of items.entries()) {
      if (item.kind === "file") {
        fileItemIndexByWalkIndex.set(walkIndex, fileItems.length);
        fileItems.push(item);
      }
    }

    const probed = yield* Effect.promise(() => probeFilesConcurrently(fileItems));

    const visited = new Set<string>();
    interface FileReadTask {
      readonly walkIndex: number;
      readonly root: string;
      readonly path: string;
      readonly canonical: string;
      readonly mtimeMs: number;
      readonly fingerprint: string;
    }
    type WalkOutcome =
      | { readonly kind: "dirError"; readonly path: string }
      | { readonly kind: "fileError"; readonly root: string; readonly path: string }
      | { readonly kind: "skip" }
      | {
          readonly kind: "cached";
          readonly root: string;
          readonly path: string;
          readonly canonical: string;
          readonly fingerprint: string;
          readonly data: CachedDatabase["data"];
        }
      | { readonly kind: "pendingRead"; readonly taskIndex: number };

    const outcomes: WalkOutcome[] = new Array(items.length);
    const toRead: FileReadTask[] = [];
    let cacheHits = 0;

    for (const [walkIndex, item] of items.entries()) {
      if (item.kind === "dirError") {
        outcomes[walkIndex] = item;
        continue;
      }
      const probe = probed[fileItemIndexByWalkIndex.get(walkIndex)!]!;
      if (probe.canonical === null) {
        outcomes[walkIndex] = { kind: "fileError", root: item.root, path: item.path };
        continue;
      }
      if (visited.has(probe.canonical)) {
        outcomes[walkIndex] = { kind: "skip" };
        continue;
      }
      visited.add(probe.canonical);
      if (probe.fingerprint === null) {
        outcomes[walkIndex] = { kind: "fileError", root: item.root, path: item.path };
        continue;
      }
      const cached = dbCache.get(probe.canonical);
      if (cached !== undefined && cached.fingerprint === probe.fingerprint) {
        cacheHits += 1;
        outcomes[walkIndex] = {
          kind: "cached",
          root: item.root,
          path: item.path,
          canonical: probe.canonical,
          fingerprint: probe.fingerprint,
          data: cached.data,
        };
        continue;
      }
      const taskIndex = toRead.length;
      toRead.push({
        walkIndex,
        root: item.root,
        path: item.path,
        canonical: probe.canonical,
        mtimeMs: probe.mtimeMs,
        fingerprint: probe.fingerprint,
      });
      outcomes[walkIndex] = { kind: "pendingRead", taskIndex };
    }

    const readResults = yield* Effect.forEach(
      toRead,
      Effect.fnUntraced(function* (task) {
        return yield* readDatabase(
          task.path,
          NodePath.basename(task.path, ".db"),
          task.mtimeMs,
        ).pipe(
          Effect.provide(NodeSqliteClient.layer({ filename: task.path, readonly: true })),
          Effect.withTracerEnabled(false),
          Effect.map((data) => ({ ok: true as const, data })),
          Effect.orElseSucceed(() => ({ ok: false as const })),
        );
      }),
      { concurrency: DB_READ_CONCURRENCY },
    );

    let cacheChanged = false;
    const errors: string[] = [];
    const pending: Array<{
      readonly root: string;
      readonly path: string;
      readonly data: NonNullable<CachedDatabase["data"]>;
    }> = [];
    const hasher = NodeCrypto.createHash("sha256");
    hasher.update(MODEL_TABLE_HASH);
    hasher.update("\n");

    for (const outcome of outcomes) {
      if (outcome.kind === "skip") continue;
      if (outcome.kind === "dirError") {
        errors.push(outcome.path);
        hasher.update(`E\0${outcome.path}\n`);
        continue;
      }
      if (outcome.kind === "fileError") {
        errors.push(outcome.path);
        hasher.update(`F!\0${outcome.root}\0${outcome.path}\n`);
        continue;
      }
      if (outcome.kind === "cached") {
        if (outcome.data === null) {
          hasher.update(`N\0${outcome.canonical}\0${outcome.fingerprint}\n`);
          continue;
        }
        hasher.update(
          `D\0${outcome.root}\0${outcome.path}\0${outcome.canonical}\0${outcome.fingerprint}\n`,
        );
        pending.push({ root: outcome.root, path: outcome.path, data: outcome.data });
        continue;
      }

      const task = toRead[outcome.taskIndex]!;
      const result = readResults[outcome.taskIndex]!;
      if (!result.ok) {
        errors.push(task.path);
        hasher.update(`F!\0${task.root}\0${task.path}\n`);
        continue;
      }
      dbCache.set(task.canonical, { fingerprint: task.fingerprint, data: result.data });
      cacheChanged = true;
      if (result.data === null) {
        hasher.update(`N\0${task.canonical}\0${task.fingerprint}\n`);
        continue;
      }
      hasher.update(`D\0${task.root}\0${task.path}\0${task.canonical}\0${task.fingerprint}\n`);
      pending.push({ root: task.root, path: task.path, data: result.data });
    }

    for (const key of dbCache.keys()) {
      if (!visited.has(key)) {
        dbCache.delete(key);
        cacheChanged = true;
      }
    }

    const walkSignature = hasher.digest("hex");
    const stats = {
      filesFound: fileItems.length,
      cacheHits,
      cacheMisses: toRead.length,
    };

    if (options?.canSkipResolve?.(walkSignature, missingRoots) === true) {
      return {
        walkSignature,
        missingRoots,
        files: [],
        errors,
        cacheChanged,
        memoized: true,
        skippedByCaller: true,
        stats,
      };
    }

    if (lastResolved !== null && lastResolved.walkSignature === walkSignature) {
      return {
        walkSignature,
        missingRoots,
        files: lastResolved.files,
        errors: lastResolved.errors,
        cacheChanged,
        memoized: true,
        skippedByCaller: false,
        stats,
      };
    }

    const files = yield* resolveCandidates(pending);
    lastResolved = { walkSignature, files, errors };
    return {
      walkSignature,
      missingRoots,
      files,
      errors,
      cacheChanged,
      memoized: false,
      skippedByCaller: false,
      stats,
    };
  });

  const read = Effect.fnUntraced(function* (
    conversationsDirectories: string | readonly string[],
    sinceMs: number,
    dbCache: Map<string, CachedDatabase> = new Map(),
  ) {
    const roots =
      typeof conversationsDirectories === "string"
        ? [conversationsDirectories]
        : conversationsDirectories;
    const result = yield* readUnfiltered(roots, dbCache);
    return {
      files: result.files.map((file) => ({
        root: file.root,
        path: file.path,
        records: [...projectScanFileRecords(file, sinceMs)],
      })),
      errors: [...result.errors],
      memoized: result.memoized,
      stats: result.stats,
    };
  });

  return { readUnfiltered, read } as const;
}
