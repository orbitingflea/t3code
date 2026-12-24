// oxlint-disable effecttsgo/node-builtin-import -- identifies ledger files as the transcript reader identifies directories.
import * as NodeFSP from "node:fs/promises";

import type { ServerSettings } from "@t3tools/contracts/settings";
import type { UsageProviderKind, UsageSource } from "@t3tools/contracts/usage";
import {
  parseTimestampMs,
  tokenCount,
  totalTokens,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { antigravityRateModel } from "../../provider/Drivers/antigravityUsageReader.ts";
import { CLAUDE_SYNTHETIC_MODEL } from "../../provider/Drivers/claudeUsage.ts";
import { allowedUsageProviders, configuredPaths } from "./usageSourceConfig.ts";

export const USAGE_CALL_LEDGER_ENV = "T3CODE_USAGE_CALL_LEDGER_PATH";

const LEDGER_UNREADABLE_MESSAGE = "A call ledger file could not be read; usage may be incomplete.";

const RUNNER_PROVIDERS = new Map<unknown, UsageProviderKind>([
  ["claude", "claude"],
  ["codex", "codex"],
  ["agy", "antigravity"],
]);

// A page blocks the event loop for its whole statement.all().
const PAGE_ROWS = 512;

interface LedgerRow {
  readonly row_id: number;
  readonly call_id: unknown;
  readonly written: unknown;
  readonly runner: unknown;
  readonly model: unknown;
  readonly input_tokens: unknown;
  readonly cache_read_tokens: unknown;
  readonly cache_write_tokens: unknown;
  readonly output_tokens: unknown;
  readonly native_session_id: unknown;
}

// The ledger normalizes every runner alike: input excludes cache reads and writes, and
// output includes reasoning.
function usageRecord(row: LedgerRow): UsageRecord | null {
  const provider = RUNNER_PROVIDERS.get(row.runner);
  const timestampMs = parseTimestampMs(row.written);
  if (provider === undefined || timestampMs === null) return null;
  const totals = {
    uncachedInputTokens: tokenCount(row.input_tokens),
    cachedInputTokens: tokenCount(row.cache_read_tokens),
    cacheCreationTokens: tokenCount(row.cache_write_tokens),
    outputTokens: tokenCount(row.output_tokens),
    reasoningTokens: 0,
  };
  if (totalTokens(totals) === 0) return null;
  const model = (typeof row.model === "string" && row.model.trim()) || "unknown";
  if (model === CLAUDE_SYNTHETIC_MODEL) return null;
  const rateModel = provider === "antigravity" ? antigravityRateModel(model) : model;
  return {
    provider,
    timestampMs,
    model,
    ...(rateModel === model ? {} : { rateModel }),
    sessionId:
      typeof row.native_session_id === "string" && row.native_session_id.length > 0
        ? row.native_session_id
        : String(row.call_id),
    totals,
    reportedCostUsd: null,
    speed: "standard",
    // Keyed records are all held until the scan ends; a ledger has one row per call anyway.
    dedupeKey: null,
  };
}

interface Ledger {
  readonly identity: string;
  readonly sinceMs: number;
  lastRowId: number;
  lastCallId: string | null;
  rowCount: number;
  // Ordered by time, so a scan reads only its window.
  readonly records: Array<UsageRecord>;
}

// `written` is fixed-width UTC text that sorts as time; a prefix sorts before its whole millisecond.
const writtenSince = (sinceMs: number) =>
  sinceMs > 0 ? DateTime.formatIso(DateTime.makeUnsafe(sinceMs)).slice(0, -1) : "";

function firstAtOrAfter(records: ReadonlyArray<UsageRecord>, sinceMs: number): number {
  let low = 0;
  let high = records.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (records[middle]!.timestampMs < sinceMs) low = middle + 1;
    else high = middle;
  }
  return low;
}

interface SessionSource {
  readonly provider: UsageProviderKind;
  readonly files?: ReadonlyArray<{ readonly records: ReadonlyArray<UsageRecord> }> | null;
  readonly records?: ReadonlyArray<UsageRecord>;
  readonly tailRecords?: ReadonlyArray<UsageRecord>;
}

function sessionsOnDisk(
  providers: ReadonlySet<UsageProviderKind>,
  sources: ReadonlyArray<Iterable<SessionSource>>,
): ReadonlyMap<UsageProviderKind, ReadonlySet<string>> {
  const sessions = new Map<UsageProviderKind, Set<string>>();
  for (const provider of providers) sessions.set(provider, new Set());
  const add = (known: Set<string>, records: ReadonlyArray<UsageRecord> | undefined) => {
    let previous = "";
    for (const { sessionId } of records ?? []) {
      if (sessionId === previous) continue;
      previous = sessionId;
      known.add(sessionId);
    }
  };
  for (const group of sources) {
    for (const source of group) {
      const known = sessions.get(source.provider);
      if (known === undefined) continue;
      for (const file of source.files ?? []) add(known, file.records);
      add(known, source.records);
      add(known, source.tailRecords);
    }
  }
  return sessions;
}

interface LedgerScan {
  readonly provider: UsageProviderKind;
  readonly dir: string;
  readonly volumeId: string;
  readonly status?: UsageSource["status"];
  readonly message?: string;
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly records: ReadonlyArray<UsageRecord>;
    readonly malformedRecords: ReadonlyArray<number>;
  }>;
}

export const makeCallLedgerUsage = Effect.gen(function* () {
  const paths = yield* configuredPaths(USAGE_CALL_LEDGER_ENV);
  const ledgers = new Map<string, Ledger>();
  // Concurrent windows share each ledger's saved rows.
  const lock = yield* Semaphore.make(1);

  const readNewRows = Effect.fn("callLedger.readNewRows")(function* (
    path: string,
    identity: string,
    sinceMs: number,
  ) {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe("PRAGMA busy_timeout = 100");
    yield* Effect.gen(function* () {
      const [bounds] = yield* sql.unsafe<{
        readonly total: number;
        readonly last: number | null;
      }>("SELECT count(*) AS total, max(rowid) AS last FROM agent_call");
      const total = bounds?.total ?? 0;
      const last = bounds?.last ?? 0;

      const loadFresh = Effect.gen(function* () {
        const [start] = yield* sql.unsafe<{ readonly first: number | null }>(
          "SELECT min(rowid) AS first FROM agent_call WHERE written >= ?",
          [writtenSince(sinceMs)],
        );
        const lastRowId = (start?.first ?? last + 1) - 1;
        let lastCallId: string | null = null;
        if (lastRowId > 0 && lastRowId >= last) {
          const [anchor] = yield* sql.unsafe<{ readonly call_id: unknown }>(
            "SELECT call_id FROM agent_call WHERE rowid = ?",
            [lastRowId],
          );
          lastCallId = anchor === undefined ? null : String(anchor.call_id);
        }
        const fresh: Ledger = {
          identity,
          sinceMs,
          lastRowId,
          lastCallId,
          rowCount: total,
          records: [],
        };
        ledgers.set(path, fresh);
        return fresh;
      });

      const readRange = Effect.fnUntraced(function* (target: Ledger) {
        let ordered = true;
        let rowsRead = 0;
        while (target.lastRowId < last) {
          const rows = yield* sql
            .unsafe<LedgerRow>(
              `SELECT rowid AS row_id, call_id, written, runner, model, input_tokens, cache_read_tokens,
                 cache_write_tokens, output_tokens, native_session_id
               FROM agent_call WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?`,
              [target.lastRowId, last, PAGE_ROWS],
            )
            .pipe(Effect.withTracerEnabled(false));
          rowsRead += rows.length;
          for (const row of rows) {
            const record = usageRecord(row);
            if (record === null || record.timestampMs < target.sinceMs) continue;
            const previous = target.records.at(-1);
            if (previous !== undefined && record.timestampMs < previous.timestampMs) {
              ordered = false;
            }
            target.records.push(record);
          }
          const lastRow = rows.at(-1);
          if (lastRow === undefined) break;
          target.lastRowId = lastRow.row_id;
          target.lastCallId = String(lastRow.call_id);
          yield* Effect.yieldNow;
        }
        // Writers commit out of clock order by at most their own lock wait.
        if (!ordered) target.records.sort((a, b) => a.timestampMs - b.timestampMs);
        return rowsRead;
      });

      let ledger = ledgers.get(path);
      let anchorMoved = false;
      if (
        ledger !== undefined &&
        ledger.identity === identity &&
        sinceMs >= ledger.sinceMs &&
        last >= ledger.lastRowId &&
        total >= ledger.rowCount &&
        ledger.lastRowId > 0
      ) {
        // Deletions or VACUUM can renumber rowids; confirm the saved anchor still holds its call.
        const [anchor] = yield* sql.unsafe<{ readonly call_id: unknown }>(
          "SELECT call_id FROM agent_call WHERE rowid = ?",
          [ledger.lastRowId],
        );
        anchorMoved = anchor === undefined || String(anchor.call_id) !== ledger.lastCallId;
      }
      // Rows are only appended, so saved rows stay valid until replaced, shrunk, or renumbered.
      const incremental =
        ledger !== undefined &&
        ledger.identity === identity &&
        sinceMs >= ledger.sinceMs &&
        last >= ledger.lastRowId &&
        total >= ledger.rowCount &&
        !anchorMoved;
      if (!incremental || ledger === undefined) {
        const fresh = yield* loadFresh;
        yield* readRange(fresh);
        return;
      }
      const appended = yield* readRange(ledger);
      if (ledger.rowCount + appended !== total) {
        // Prior rows were deleted while new rows grew the table; reload cleanly.
        const fresh = yield* loadFresh;
        yield* readRange(fresh);
        return;
      }
      ledger.rowCount = total;
    }).pipe(sql.withTransaction);
  });

  // A call whose session was also read from disk, in this scan or a saved one, counts once, from disk.
  const scan = Effect.fn("callLedger.scan")(function* (
    settings: ServerSettings,
    windowStartMs: number,
    readFromDisk: ReadonlyArray<Iterable<SessionSource>>,
  ) {
    const scans: Array<LedgerScan> = [];
    if (paths.length === 0) return scans;
    const allowed = allowedUsageProviders(settings);
    if (allowed.size === 0) return scans;
    let onDisk: ReturnType<typeof sessionsOnDisk> | undefined;
    const read = new Set<string>();
    for (const path of paths) {
      const stats = yield* Effect.promise(() => NodeFSP.stat(path).catch(() => null));
      if (stats === null || !stats.isFile()) {
        ledgers.delete(path);
        continue;
      }
      const identity = `${stats.dev}:${stats.ino}`;
      if (read.has(identity)) continue;
      read.add(identity);
      const unread = yield* readNewRows(path, identity, windowStartMs).pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: path, readonly: true })),
        Effect.as(false),
        Effect.orElseSucceed(() => true),
        Effect.catchDefect(() => Effect.succeed(true)),
      );
      const ledger = ledgers.get(path);
      const records = new Map<UsageProviderKind, Array<UsageRecord>>();
      if (ledger?.identity === identity) {
        const start = firstAtOrAfter(ledger.records, windowStartMs);
        for (let index = start; index < ledger.records.length; index += 1) {
          const record = ledger.records[index]!;
          if (!allowed.has(record.provider)) continue;
          onDisk ??= sessionsOnDisk(allowed, readFromDisk);
          if (onDisk.get(record.provider)?.has(record.sessionId)) continue;
          const kept = records.get(record.provider);
          if (kept === undefined) records.set(record.provider, [record]);
          else kept.push(record);
        }
      }
      for (const provider of allowed) {
        const kept = records.get(provider);
        if (kept === undefined && !unread) continue;
        scans.push({
          provider,
          dir: path,
          volumeId: identity,
          files: kept === undefined ? [] : [{ path, records: kept, malformedRecords: [] }],
          ...(unread ? { status: "partial", message: LEDGER_UNREADABLE_MESSAGE } : {}),
        });
      }
    }
    return scans;
  }, lock.withPermit);

  return { scan };
});
