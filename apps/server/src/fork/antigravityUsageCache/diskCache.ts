import type { ProviderUsageScan, UsageRecord } from "@t3tools/provider-core/server/usage";

import type {
  CachedDatabase,
  UsageCandidate,
} from "../../provider/Drivers/antigravityUsageReader.ts";

const ANTIGRAVITY_USAGE_CACHE_VERSION = 1 as const;

export const ANTIGRAVITY_USAGE_CACHE_FILE_NAME = "antigravity-usage-cache-v1.json";

export interface CachedScanFile {
  readonly path: string;
  readonly records: readonly UsageRecord[];
  readonly minTimestampMs: number;
  readonly maxTimestampMs: number;
}

export interface CachedProviderScan {
  readonly dir: string;
  readonly status: "ok" | "partial";
  readonly message?: string;
  readonly files: readonly CachedScanFile[] | null;
  readonly hasRecords: boolean;
}

export interface ProvisionalSnapshot {
  readonly scopeKey: string;
  readonly walkSignature: string;
  readonly scans: readonly CachedProviderScan[];
}

export interface DecodedAntigravityDiskCache {
  readonly dbs: Map<string, CachedDatabase>;
  readonly snapshot: ProvisionalSnapshot | null;
}

type SerializedCandidate =
  | readonly [
      timestampMs: number,
      modelIndex: number,
      sessionIndex: number,
      uncachedInputTokens: number,
      cachedInputTokens: number,
      cacheCreationTokens: number,
      outputTokens: number,
      reasoningTokens: number,
      dedupeKey: string,
      modelId: number,
      modelQuality: number,
      timestampQuality: number,
    ]
  | readonly [
      timestampMs: number,
      modelIndex: number,
      sessionIndex: number,
      uncachedInputTokens: number,
      cachedInputTokens: number,
      cacheCreationTokens: number,
      outputTokens: number,
      reasoningTokens: number,
      dedupeKey: string,
      modelId: number,
      modelQuality: number,
      timestampQuality: number,
      keys: readonly string[],
    ];

interface SerializedDatabaseData {
  readonly c: readonly SerializedCandidate[];
  readonly m: readonly (readonly [number, number | null])[];
}

interface SerializedDatabaseEntry {
  readonly f: string;
  readonly d: SerializedDatabaseData | null;
}

type SerializedResolvedRecord =
  | readonly [
      timestampMs: number,
      modelIndex: number,
      sessionIndex: number,
      uncachedInputTokens: number,
      cachedInputTokens: number,
      cacheCreationTokens: number,
      outputTokens: number,
      reasoningTokens: number,
      dedupeKey: string | null,
    ]
  | readonly [
      timestampMs: number,
      modelIndex: number,
      sessionIndex: number,
      uncachedInputTokens: number,
      cachedInputTokens: number,
      cacheCreationTokens: number,
      outputTokens: number,
      reasoningTokens: number,
      dedupeKey: string | null,
      rateModelIndex: number,
    ];

interface SerializedScanFile {
  readonly p: string;
  readonly r: readonly SerializedResolvedRecord[];
}

interface SerializedProviderScan {
  readonly d: string;
  readonly s: "ok" | "partial";
  readonly m?: string;
  readonly f: readonly SerializedScanFile[] | null;
}

interface SerializedSnapshot {
  readonly k: string;
  readonly w: string;
  readonly s: readonly SerializedProviderScan[];
}

interface SerializedAntigravityDiskCache {
  readonly version: number;
  readonly models: readonly string[];
  readonly sessions: readonly string[];
  readonly dbs: Readonly<Record<string, SerializedDatabaseEntry>>;
  readonly snapshot?: SerializedSnapshot | null;
}

interface InternTables {
  readonly models: string[];
  readonly sessions: string[];
  readonly modelIndex: Map<string, number>;
  readonly sessionIndex: Map<string, number>;
}

function makeInternTables(): InternTables {
  return { models: [], sessions: [], modelIndex: new Map(), sessionIndex: new Map() };
}

function intern(table: string[], index: Map<string, number>, value: string): number {
  const existing = index.get(value);
  if (existing !== undefined) return existing;
  const next = table.length;
  table.push(value);
  index.set(value, next);
  return next;
}

export function timestampBounds(records: readonly UsageRecord[]): {
  readonly minTimestampMs: number;
  readonly maxTimestampMs: number;
} {
  let min = Infinity;
  let max = -Infinity;
  for (const record of records) {
    if (record.timestampMs < min) min = record.timestampMs;
    if (record.timestampMs > max) max = record.timestampMs;
  }
  return { minTimestampMs: min, maxTimestampMs: max };
}

function toCachedScanFile(path: string, records: readonly UsageRecord[]): CachedScanFile {
  const { minTimestampMs, maxTimestampMs } = timestampBounds(records);
  return { path, records, minTimestampMs, maxTimestampMs };
}

export function toCachedProviderScans(
  scans: ReadonlyArray<ProviderUsageScan>,
): readonly CachedProviderScan[] {
  return scans.map((scan) => {
    const files =
      scan.files === null
        ? null
        : scan.files.map((file) => toCachedScanFile(file.path, file.records));
    const hasRecords = files !== null && files.some((file) => file.records.length > 0);
    return {
      dir: scan.dir,
      status: scan.status === "partial" ? "partial" : "ok",
      ...(scan.message === undefined ? {} : { message: scan.message }),
      files,
      hasRecords,
    };
  });
}

export function projectScanFileRecords(
  file: Pick<CachedScanFile, "records" | "minTimestampMs" | "maxTimestampMs">,
  sinceMs: number,
): readonly UsageRecord[] {
  if (file.records.length === 0 || file.maxTimestampMs < sinceMs) return [];
  if (file.minTimestampMs >= sinceMs) return file.records;
  return file.records.filter((record) => record.timestampMs >= sinceMs);
}

export function projectProviderScans(
  scans: readonly CachedProviderScan[],
  windowStartMs: number,
  options?: { readonly refreshing?: boolean },
): ReadonlyArray<ProviderUsageScan> {
  const markRefreshing = options?.refreshing === true;
  return scans.map((scan) => ({
    dir: scan.dir,
    status: scan.status,
    ...(scan.message === undefined ? {} : { message: scan.message }),
    files:
      scan.files === null
        ? null
        : scan.files.map((file) => ({
            path: file.path,
            records: projectScanFileRecords(file, windowStartMs),
          })),
    ...(markRefreshing && scan.hasRecords ? { refreshing: true as const } : {}),
  }));
}

function serializeCandidate(candidate: UsageCandidate, tables: InternTables): SerializedCandidate {
  const { record, modelId, modelQuality, keys, timestampQuality } = candidate;
  const dedupeKey = record.dedupeKey ?? "";
  const base = [
    record.timestampMs,
    intern(tables.models, tables.modelIndex, record.model),
    intern(tables.sessions, tables.sessionIndex, record.sessionId),
    record.totals.uncachedInputTokens,
    record.totals.cachedInputTokens,
    record.totals.cacheCreationTokens,
    record.totals.outputTokens,
    record.totals.reasoningTokens,
    dedupeKey,
    modelId,
    modelQuality,
    timestampQuality,
  ] as const;
  return keys.length === 1 && keys[0] === dedupeKey ? base : [...base, keys];
}

function serializeDatabaseEntry(
  entry: CachedDatabase,
  tables: InternTables,
): SerializedDatabaseEntry {
  if (entry.data === null) return { f: entry.fingerprint, d: null };
  const models: Array<readonly [number, number | null]> = [];
  for (const [id, model] of entry.data.models) {
    models.push([id, model === null ? null : intern(tables.models, tables.modelIndex, model)]);
  }
  return {
    f: entry.fingerprint,
    d: {
      c: entry.data.candidates.map((candidate) => serializeCandidate(candidate, tables)),
      m: models,
    },
  };
}

function serializeResolvedRecord(
  record: UsageRecord,
  tables: InternTables,
): SerializedResolvedRecord {
  const base = [
    record.timestampMs,
    intern(tables.models, tables.modelIndex, record.model),
    intern(tables.sessions, tables.sessionIndex, record.sessionId),
    record.totals.uncachedInputTokens,
    record.totals.cachedInputTokens,
    record.totals.cacheCreationTokens,
    record.totals.outputTokens,
    record.totals.reasoningTokens,
    record.dedupeKey,
  ] as const;
  return record.rateModel === undefined
    ? base
    : [...base, intern(tables.models, tables.modelIndex, record.rateModel)];
}

function serializeSnapshot(
  snapshot: ProvisionalSnapshot,
  tables: InternTables,
): SerializedSnapshot {
  return {
    k: snapshot.scopeKey,
    w: snapshot.walkSignature,
    s: snapshot.scans.map((scan) => ({
      d: scan.dir,
      s: scan.status,
      ...(scan.message === undefined ? {} : { m: scan.message }),
      f:
        scan.files === null
          ? null
          : scan.files.map((file) => ({
              p: file.path,
              r: file.records.map((record) => serializeResolvedRecord(record, tables)),
            })),
    })),
  };
}

/** Yields the cache document in chunks so large caches never materialize as one string. */
export function encodeAntigravityDiskCache(
  dbs: ReadonlyMap<string, CachedDatabase>,
  snapshot: ProvisionalSnapshot | null,
): Iterable<string> {
  // Snapshot synchronously so encoding stays consistent if the caller mutates state later.
  const entries = [...dbs];
  function* stream(): Iterable<string> {
    const tables = makeInternTables();
    yield '{"dbs":{';
    for (const [index, [canonical, entry]] of entries.entries()) {
      const serialized = serializeDatabaseEntry(entry, tables);
      yield `${index === 0 ? "" : ","}${JSON.stringify(canonical)}:${JSON.stringify(serialized)}`;
    }
    yield "}";
    if (snapshot !== null) {
      yield `,"snapshot":${JSON.stringify(serializeSnapshot(snapshot, tables))}`;
    }
    const tail = JSON.stringify({
      version: ANTIGRAVITY_USAGE_CACHE_VERSION,
      models: tables.models,
      sessions: tables.sessions,
    });
    yield `,${tail.slice(1)}`;
  }
  return stream();
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function decodeCandidate(
  row: unknown,
  models: readonly string[],
  sessions: readonly string[],
): UsageCandidate | null {
  if (!Array.isArray(row) || (row.length !== 12 && row.length !== 13)) return null;
  const [
    timestampMs,
    modelIndex,
    sessionIndex,
    uncachedInputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens,
    dedupeKey,
    modelId,
    modelQuality,
    timestampQuality,
    rawKeys,
  ] = row as readonly unknown[];
  const model = typeof modelIndex === "number" ? models[modelIndex] : undefined;
  const sessionId = typeof sessionIndex === "number" ? sessions[sessionIndex] : undefined;
  if (
    !isFiniteNumber(timestampMs) ||
    model === undefined ||
    sessionId === undefined ||
    !isFiniteNumber(uncachedInputTokens) ||
    !isFiniteNumber(cachedInputTokens) ||
    !isFiniteNumber(cacheCreationTokens) ||
    !isFiniteNumber(outputTokens) ||
    !isFiniteNumber(reasoningTokens) ||
    typeof dedupeKey !== "string" ||
    !isFiniteNumber(modelId) ||
    !isFiniteNumber(modelQuality) ||
    !isFiniteNumber(timestampQuality)
  ) {
    return null;
  }
  let keys: readonly string[];
  if (row.length === 12) {
    keys = [dedupeKey];
  } else {
    if (!isStringArray(rawKeys)) return null;
    keys = rawKeys;
  }
  return {
    record: {
      provider: "antigravity",
      sessionId,
      timestampMs,
      model,
      totals: {
        uncachedInputTokens,
        cachedInputTokens,
        cacheCreationTokens,
        outputTokens,
        reasoningTokens,
      },
      reportedCostUsd: null,
      speed: "standard",
      dedupeKey,
    },
    modelId,
    modelQuality,
    keys,
    timestampQuality,
  };
}

function decodeResolvedRecord(
  row: unknown,
  models: readonly string[],
  sessions: readonly string[],
): UsageRecord | null {
  if (!Array.isArray(row) || (row.length !== 9 && row.length !== 10)) return null;
  const [
    timestampMs,
    modelIndex,
    sessionIndex,
    uncachedInputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens,
    dedupeKey,
    rateModelIndex,
  ] = row as readonly unknown[];
  const model = typeof modelIndex === "number" ? models[modelIndex] : undefined;
  const sessionId = typeof sessionIndex === "number" ? sessions[sessionIndex] : undefined;
  const rateModel =
    row.length === 10
      ? typeof rateModelIndex === "number"
        ? models[rateModelIndex]
        : undefined
      : undefined;
  if (
    !isFiniteNumber(timestampMs) ||
    model === undefined ||
    sessionId === undefined ||
    !isFiniteNumber(uncachedInputTokens) ||
    !isFiniteNumber(cachedInputTokens) ||
    !isFiniteNumber(cacheCreationTokens) ||
    !isFiniteNumber(outputTokens) ||
    !isFiniteNumber(reasoningTokens) ||
    (dedupeKey !== null && typeof dedupeKey !== "string") ||
    (row.length === 10 && rateModel === undefined)
  ) {
    return null;
  }
  return {
    provider: "antigravity",
    sessionId,
    timestampMs,
    model,
    ...(rateModel === undefined ? {} : { rateModel }),
    totals: {
      uncachedInputTokens,
      cachedInputTokens,
      cacheCreationTokens,
      outputTokens,
      reasoningTokens,
    },
    reportedCostUsd: null,
    speed: "standard",
    dedupeKey,
  };
}

function decodeSnapshot(
  raw: unknown,
  models: readonly string[],
  sessions: readonly string[],
): ProvisionalSnapshot | null {
  if (typeof raw !== "object" || raw === null) return null;
  const candidate = raw as Partial<SerializedSnapshot>;
  if (
    typeof candidate.k !== "string" ||
    typeof candidate.w !== "string" ||
    !Array.isArray(candidate.s)
  ) {
    return null;
  }
  const scans: CachedProviderScan[] = [];
  for (const rawScan of candidate.s as readonly unknown[]) {
    if (typeof rawScan !== "object" || rawScan === null) return null;
    const entry = rawScan as Partial<SerializedProviderScan>;
    if (
      typeof entry.d !== "string" ||
      (entry.s !== "ok" && entry.s !== "partial") ||
      (entry.m !== undefined && typeof entry.m !== "string")
    ) {
      return null;
    }
    let files: CachedScanFile[] | null;
    if (entry.f === null) {
      files = null;
    } else if (Array.isArray(entry.f)) {
      files = [];
      for (const rawFile of entry.f as readonly unknown[]) {
        if (typeof rawFile !== "object" || rawFile === null) return null;
        const fileEntry = rawFile as Partial<SerializedScanFile>;
        if (typeof fileEntry.p !== "string" || !Array.isArray(fileEntry.r)) return null;
        const records: UsageRecord[] = [];
        for (const rawRecord of fileEntry.r as readonly unknown[]) {
          const decoded = decodeResolvedRecord(rawRecord, models, sessions);
          if (decoded === null) return null;
          records.push(decoded);
        }
        files.push(toCachedScanFile(fileEntry.p, records));
      }
    } else {
      return null;
    }
    scans.push({
      dir: entry.d,
      status: entry.s,
      ...(entry.m === undefined ? {} : { message: entry.m }),
      files,
      hasRecords: files !== null && files.some((file) => file.records.length > 0),
    });
  }
  return { scopeKey: candidate.k, walkSignature: candidate.w, scans };
}

export function decodeAntigravityDiskCache(raw: string): DecodedAntigravityDiskCache {
  const empty: DecodedAntigravityDiskCache = { dbs: new Map(), snapshot: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return empty;
  }
  if (typeof parsed !== "object" || parsed === null) return empty;
  const root = parsed as Partial<SerializedAntigravityDiskCache>;
  if (root.version !== ANTIGRAVITY_USAGE_CACHE_VERSION) return empty;
  if (!isStringArray(root.models) || !isStringArray(root.sessions)) return empty;
  if (typeof root.dbs !== "object" || root.dbs === null || Array.isArray(root.dbs)) return empty;

  const dbs = new Map<string, CachedDatabase>();
  for (const [canonical, rawEntry] of Object.entries(root.dbs)) {
    if (typeof rawEntry !== "object" || rawEntry === null) continue;
    const entry = rawEntry as Partial<SerializedDatabaseEntry>;
    if (typeof entry.f !== "string") continue;
    if (entry.d === null) {
      dbs.set(canonical, { fingerprint: entry.f, data: null });
      continue;
    }
    if (typeof entry.d !== "object" || entry.d === undefined) continue;
    const rawData = entry.d as Partial<SerializedDatabaseData>;
    if (!Array.isArray(rawData.c) || !Array.isArray(rawData.m)) continue;

    const candidates: UsageCandidate[] = [];
    let valid = true;
    for (const rawCandidate of rawData.c as readonly unknown[]) {
      const decoded = decodeCandidate(rawCandidate, root.models, root.sessions);
      if (decoded === null) {
        valid = false;
        break;
      }
      candidates.push(decoded);
    }
    if (!valid) continue;

    const models = new Map<number, string | null>();
    for (const pair of rawData.m as readonly unknown[]) {
      if (!Array.isArray(pair) || pair.length !== 2) {
        valid = false;
        break;
      }
      const [id, modelIndex] = pair as readonly unknown[];
      if (!isFiniteNumber(id)) {
        valid = false;
        break;
      }
      if (modelIndex === null) {
        models.set(id, null);
      } else if (typeof modelIndex === "number" && root.models[modelIndex] !== undefined) {
        models.set(id, root.models[modelIndex]);
      } else {
        valid = false;
        break;
      }
    }
    if (!valid) continue;

    dbs.set(canonical, { fingerprint: entry.f, data: { candidates, models } });
  }

  const snapshot =
    root.snapshot === undefined || root.snapshot === null
      ? null
      : decodeSnapshot(root.snapshot, root.models, root.sessions);
  return { dbs, snapshot };
}
