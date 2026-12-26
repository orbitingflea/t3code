// oxlint-disable effecttsgo/node-builtin-import -- node:sqlite, fs, and lstat read native Antigravity state read-only.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  antigravityManagedPath,
  antigravityProfileRoot,
} from "../../provider/acp/AntigravityProfilePaths.ts";
import { classifyAntigravityTurnFailure } from "../../provider/acp/AntigravityTurnOutcome.ts";
import {
  antigravityStateContainer,
  type AntigravityStateLocation,
} from "../antigravityCliRuntime/antigravityStateContainer.ts";

const NATIVE_SESSION_ID = /^[\w-]+$/;
const USER_INPUT_STEP_TYPE = 14;
const PLANNER_RESPONSE_STEP_TYPE = 15;
const ERROR_STEP_TYPE = 17;
const CHECKPOINT_STEP_TYPE = 23;
const DONE_STEP_STATUS = 3;
const MAX_ERROR_PAYLOAD_BYTES = 16_384;
const MAX_INBOX_MESSAGE_FILES = 256;
const MAX_INBOX_FILE_BYTES = 256 * 1024;
const TRANSCRIPT_TAIL_BYTES = 64 * 1024;
const TRANSCRIPT_FALLBACK_TAIL_BYTES = 256 * 1024;
const DISK_READ_TIMEOUT: Duration.Input = "1 second";
const LOW_PRIORITY_MESSAGE = "MESSAGE_PRIORITY_LOW";
const CASCADE_IDLE_STATUS = "CASCADE_RUN_STATUS_IDLE";

const decodeReadReceipts = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Boolean)),
);

const decodeInboxMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optional(Schema.String),
      priority: Schema.optional(Schema.String),
    }),
  ),
);

const decodeTranscriptTailLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      step_index: Schema.Int,
      type: Schema.String,
      status: Schema.optional(Schema.String),
      tool_calls: Schema.optional(Schema.Array(Schema.Unknown)),
    }),
  ),
);

export type AntigravityInboxCheckResult = "none" | "unread" | "unknown";

export interface AntigravityConversationSummary {
  readonly status: string;
  readonly notFullyIdle: number;
  readonly stepCount: number;
}

export type AntigravityReleasedOutcome =
  | { readonly kind: "clean" }
  | {
      readonly kind: "failed";
      readonly failure: OrchestrationV2ProviderFailure;
      readonly threadDisposition: "reusable" | "broken";
    };

export type AntigravityDiskSandwichResult =
  | { readonly kind: "ready"; readonly idleIdx: number }
  | {
      readonly kind: "b1_failed";
      readonly failure: OrchestrationV2ProviderFailure;
      readonly threadDisposition: "reusable" | "broken";
    }
  | { readonly kind: "lagging" }
  | { readonly kind: "error" };

export type AntigravityCompactionCheckpointResult =
  | { readonly kind: "ready"; readonly checkpointIdx: number }
  | {
      readonly kind: "b1_failed";
      readonly failure: OrchestrationV2ProviderFailure;
      readonly threadDisposition: "reusable" | "broken";
    }
  | { readonly kind: "missing" };

export interface AntigravityDiskSandwichInput {
  readonly state: AntigravityStateLocation;
  readonly sessionId: string;
  readonly turnKind: "user" | "rwake";
  readonly compaction?: boolean | undefined;
  readonly expectedUserInputs?: number | undefined;
  readonly slotIdleIdx?: number | undefined;
  readonly preSupersededIdx?: number | undefined;
}

async function resolveConversationSummariesPath(
  state: AntigravityStateLocation,
): Promise<{ readonly path: string; readonly info: NodeFS.Stats } | undefined> {
  if (state.appFolder === "antigravity-acp") {
    const profileRoot = await antigravityProfileRoot(state.root);
    if (profileRoot === undefined) return undefined;
    return antigravityManagedPath(
      profileRoot,
      ["antigravity-acp", "conversation_summaries.db"],
      "file",
    );
  }
  const cliRoot = await NodeFSP.realpath(NodePath.join(state.root, "antigravity-cli")).catch(
    () => undefined,
  );
  if (cliRoot === undefined) return undefined;
  const rootInfo = await NodeFSP.lstat(cliRoot).catch(() => undefined);
  if (rootInfo === undefined || !rootInfo.isDirectory()) return undefined;
  return antigravityManagedPath(cliRoot, ["conversation_summaries.db"], "file");
}

function withReadOnlySqlite<A>(
  file: string,
  expectedInfo: NodeFS.Stats,
  read: (db: NodeSqlite.DatabaseSync) => A,
): { readonly ok: true; readonly value: A } | { readonly ok: false } {
  let db: NodeSqlite.DatabaseSync | undefined;
  try {
    db = new NodeSqlite.DatabaseSync(file, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 100");
    db.exec("BEGIN");
    let inTx = true;
    try {
      const value = read(db);
      const afterStat = NodeFS.lstatSync(file);
      if (
        afterStat.isSymbolicLink() ||
        !afterStat.isFile() ||
        afterStat.dev !== expectedInfo.dev ||
        afterStat.ino !== expectedInfo.ino
      ) {
        return { ok: false };
      }
      db.exec("COMMIT");
      inTx = false;
      return { ok: true, value };
    } finally {
      if (inTx) {
        try {
          db.exec("ROLLBACK");
        } catch {}
      }
    }
  } catch {
    return { ok: false };
  } finally {
    if (db !== undefined) {
      try {
        db.close();
      } catch {}
    }
  }
}

function readSummarySync(
  file: string,
  info: NodeFS.Stats,
  sessionId: string,
):
  | { readonly ok: true; readonly summary: AntigravityConversationSummary | null }
  | { readonly ok: false } {
  const result = withReadOnlySqlite(file, info, (db) => {
    const hasTable =
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_summaries'",
        )
        .get() !== undefined;
    if (!hasTable) return undefined;
    const row = db
      .prepare(
        "SELECT status, not_fully_idle, step_count FROM conversation_summaries WHERE conversation_id = ?",
      )
      .get(sessionId) as
      | {
          readonly status?: unknown;
          readonly not_fully_idle?: unknown;
          readonly step_count?: unknown;
        }
      | undefined;
    if (row === undefined) return null;
    if (typeof row.status !== "string" || typeof row.step_count !== "number") return undefined;
    return {
      status: row.status,
      notFullyIdle: Number(row.not_fully_idle ?? 0),
      stepCount: row.step_count,
    } satisfies AntigravityConversationSummary;
  });
  if (!result.ok || result.value === undefined) return { ok: false };
  return { ok: true, summary: result.value };
}

/** Step B: Fail-closed inbox check (`brain/<sid>/.system_generated/messages/`). */
export async function checkAntigravityInboxFailClosed(
  brainRoot: string,
  sessionId: string,
): Promise<AntigravityInboxCheckResult> {
  const segments = [sessionId, ".system_generated", "messages"];
  let current = brainRoot;
  for (const segment of segments) {
    current = NodePath.join(current, segment);
    let info: NodeFS.Stats;
    try {
      info = await NodeFSP.lstat(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      return code === "ENOENT" ? "none" : "unknown";
    }
    if (info.isSymbolicLink() || !info.isDirectory()) return "unknown";
  }
  const real = await NodeFSP.realpath(current).catch(() => undefined);
  if (real !== current) return "unknown";

  const entries = await NodeFSP.readdir(current).catch(() => undefined);
  if (entries === undefined) return "unknown";

  const messageNames = entries.filter((name) => name.endsWith(".json") && name !== "read.json");
  if (messageNames.length > MAX_INBOX_MESSAGE_FILES) return "unknown";

  let readReceipts: Readonly<Record<string, boolean>> = {};
  if (entries.includes("read.json")) {
    const receiptFile = await antigravityManagedPath(brainRoot, [...segments, "read.json"], "file");
    if (receiptFile === undefined || receiptFile.info.size > MAX_INBOX_FILE_BYTES) {
      return "unknown";
    }
    const rawReceipts = await NodeFSP.readFile(receiptFile.path, "utf8").catch(() => undefined);
    if (rawReceipts === undefined) return "unknown";
    const decodedReceipts = decodeReadReceipts(rawReceipts);
    if (Option.isNone(decodedReceipts)) return "unknown";
    readReceipts = decodedReceipts.value;
  }

  for (const name of messageNames) {
    const fileId = name.slice(0, -5);
    if (readReceipts[fileId] === true) continue;
    const file = await antigravityManagedPath(brainRoot, [...segments, name], "file");
    if (file === undefined || file.info.size > MAX_INBOX_FILE_BYTES) return "unknown";
    const raw = await NodeFSP.readFile(file.path, "utf8").catch(() => undefined);
    if (raw === undefined) return "unknown";
    const decoded = decodeInboxMessage(raw);
    if (Option.isNone(decoded)) return "unknown";
    if (decoded.value.id !== undefined && readReceipts[decoded.value.id] === true) continue;
    if (decoded.value.priority === LOW_PRIORITY_MESSAGE) continue;
    return "unread";
  }
  return "none";
}

async function readTranscriptTailStep(brainRoot: string, sessionId: string) {
  const transcript = await antigravityManagedPath(
    brainRoot,
    [sessionId, ".system_generated", "logs", "transcript.jsonl"],
    "file",
  );
  if (transcript === undefined) return { kind: "missing" as const };
  let handle: NodeFSP.FileHandle;
  try {
    handle = await NodeFSP.open(
      transcript.path,
      NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
    );
  } catch {
    return { kind: "error" as const };
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { kind: "error" as const };
    if (stat.size === 0) return { kind: "missing" as const };
    for (const byteCap of [TRANSCRIPT_TAIL_BYTES, TRANSCRIPT_FALLBACK_TAIL_BYTES]) {
      const start = Math.max(0, stat.size - byteCap);
      const buffer = Buffer.alloc(stat.size - start);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
      let end = bytesRead;
      while (end > 0 && (buffer[end - 1] === 0x0a || buffer[end - 1] === 0x0d)) {
        end -= 1;
      }
      if (end === 0) {
        if (start === 0) return { kind: "missing" as const };
        continue;
      }
      const trimmed = buffer.subarray(0, end);
      const lastNewline = trimmed.lastIndexOf(0x0a);
      if (lastNewline === -1 && start > 0) continue;
      const line = trimmed.toString("utf8", lastNewline + 1);
      const decoded = decodeTranscriptTailLine(line);
      if (Option.isNone(decoded)) return { kind: "lagging" as const };
      return { kind: "step" as const, step: decoded.value };
    }
    return { kind: "lagging" as const };
  } catch {
    return { kind: "error" as const };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function toLastStep(
  row:
    | { readonly type?: unknown; readonly status?: unknown; readonly payload?: unknown }
    | undefined,
  reachedModel: boolean,
) {
  if (typeof row?.type !== "number") return undefined;
  return {
    type: row.type,
    status: typeof row.status === "number" ? row.status : null,
    payload: row.payload instanceof Uint8Array ? row.payload : null,
    reachedModel,
    plannerFinal: false,
    blankReply: false,
  };
}

function queryB1FailureInTx(
  db: NodeSqlite.DatabaseSync,
  preSupersededIdx: number,
  now: DateTime.Utc,
):
  | {
      readonly failure: OrchestrationV2ProviderFailure;
      readonly threadDisposition: "reusable" | "broken";
    }
  | undefined {
  const firstUi = db
    .prepare("SELECT MIN(idx) AS idx FROM steps WHERE idx > ? AND step_type = ?")
    .get(preSupersededIdx, USER_INPUT_STEP_TYPE) as { readonly idx?: unknown } | undefined;
  if (typeof firstUi?.idx !== "number") return undefined;
  const firstUserInputIdx = firstUi.idx;
  const hasStatus =
    db.prepare("SELECT 1 FROM pragma_table_info('steps') WHERE name = 'status'").get() !==
    undefined;
  const row = db
    .prepare(
      `SELECT step_type AS type, ${hasStatus ? "status" : "NULL"} AS status,
         substr(step_payload, 1, ?) AS payload
       FROM steps WHERE idx > ? AND idx < ? ORDER BY idx DESC LIMIT 1`,
    )
    .get(MAX_ERROR_PAYLOAD_BYTES, preSupersededIdx, firstUserInputIdx) as
    | { readonly type?: unknown; readonly status?: unknown; readonly payload?: unknown }
    | undefined;
  if (row?.type !== ERROR_STEP_TYPE) return undefined;
  const reachedModel =
    db
      .prepare("SELECT 1 FROM steps WHERE idx > ? AND idx < ? AND step_type = ? LIMIT 1")
      .get(preSupersededIdx, firstUserInputIdx, PLANNER_RESPONSE_STEP_TYPE) !== undefined;
  const classified = classifyAntigravityTurnFailure("end_turn", toLastStep(row, reachedModel), now);
  if (classified === undefined) return undefined;
  return {
    failure: classified.failure,
    threadDisposition: classified.threadDisposition,
  };
}

async function resolveSessionStepsDb(state: AntigravityStateLocation, sessionId: string) {
  const conversationsRoot = await antigravityStateContainer(state, "conversations");
  if (conversationsRoot === undefined) return undefined;
  return antigravityManagedPath(conversationsRoot, [`${sessionId}.db`], "file");
}

function queryCheckpointAfterInTx(db: NodeSqlite.DatabaseSync, idx: number): number | undefined {
  const row = db
    .prepare("SELECT MIN(idx) AS idx FROM steps WHERE idx > ? AND step_type = ? AND status = ?")
    .get(idx, CHECKPOINT_STEP_TYPE, DONE_STEP_STATUS) as { readonly idx?: unknown } | undefined;
  return typeof row?.idx === "number" ? row.idx : undefined;
}

/**
 * Steps A -> B -> C -> D of the foreground-idle disk sandwich (off `CB`, 1 s cap).
 */
export const probeAntigravityForegroundIdleDisk = Effect.fn(
  "ForkAntigravityForegroundIdle.probeDiskSandwich",
)(function* (input: AntigravityDiskSandwichInput): Effect.fn.Return<AntigravityDiskSandwichResult> {
  if (!NATIVE_SESSION_ID.test(input.sessionId)) return { kind: "error" };
  const now = yield* DateTime.now;
  const probed = yield* Effect.tryPromise({
    try: async (): Promise<AntigravityDiskSandwichResult> => {
      // Step A: conversation_summaries.db
      const summaryFile = await resolveConversationSummariesPath(input.state);
      if (summaryFile === undefined) return { kind: "error" };
      const summaryRes = readSummarySync(summaryFile.path, summaryFile.info, input.sessionId);
      if (!summaryRes.ok) return { kind: "error" };
      const summary = summaryRes.summary;
      if (
        summary === null ||
        summary.status !== CASCADE_IDLE_STATUS ||
        summary.notFullyIdle !== 1 ||
        summary.stepCount <= 0
      ) {
        return { kind: "lagging" };
      }
      const S = summary.stepCount;

      // Step B: brain/<sid>/.system_generated/messages/ (fail-closed)
      const brainRoot = await antigravityStateContainer(input.state, "brain");
      if (brainRoot === undefined) return { kind: "error" };
      const inbox = await checkAntigravityInboxFailClosed(brainRoot, input.sessionId);
      if (inbox === "unknown") return { kind: "error" };
      if (inbox === "unread") return { kind: "lagging" };

      // Step C: transcript.jsonl tail
      const tail = await readTranscriptTailStep(brainRoot, input.sessionId);
      if (tail.kind === "error") return { kind: "error" };
      if (tail.kind !== "step") return { kind: "lagging" };
      const { step } = tail;
      const K = step.step_index;
      const validTailType =
        step.type === "PLANNER_RESPONSE" ||
        (input.compaction === true && step.type === "CHECKPOINT");
      if (
        !validTailType ||
        step.status !== "DONE" ||
        (step.tool_calls !== undefined && step.tool_calls.length > 0) ||
        K + 1 !== S
      ) {
        return { kind: "lagging" };
      }

      // Step D: <sid>.db (last, single RO transaction)
      const dbFile = await resolveSessionStepsDb(input.state, input.sessionId);
      if (dbFile === undefined) return { kind: "error" };

      const dbRes = withReadOnlySqlite(
        dbFile.path,
        dbFile.info,
        (db): AntigravityDiskSandwichResult => {
          const hasSteps =
            db
              .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
              .get() !== undefined;
          if (!hasSteps) return { kind: "error" };
          const maxRow = db.prepare("SELECT MAX(idx) AS maxIdx FROM steps").get() as
            | { readonly maxIdx?: unknown }
            | undefined;
          if (typeof maxRow?.maxIdx !== "number" || maxRow.maxIdx !== K) {
            return { kind: "lagging" };
          }
          const tipRow = db
            .prepare("SELECT step_type AS type, status FROM steps WHERE idx = ?")
            .get(K) as { readonly type?: unknown; readonly status?: unknown } | undefined;
          const validTipType =
            tipRow?.type === PLANNER_RESPONSE_STEP_TYPE ||
            (input.compaction === true && tipRow?.type === CHECKPOINT_STEP_TYPE);
          if (!validTipType || tipRow.status !== DONE_STEP_STATUS) {
            return { kind: "lagging" };
          }
          if (input.turnKind === "user") {
            if (input.expectedUserInputs === undefined) return { kind: "error" };
            const uiRow = db
              .prepare(
                "SELECT COUNT(*) AS uiCount, MAX(idx) AS lastUiIdx FROM steps WHERE step_type = ?",
              )
              .get(USER_INPUT_STEP_TYPE) as
              | { readonly uiCount?: unknown; readonly lastUiIdx?: unknown }
              | undefined;
            const uiCount = Number(uiRow?.uiCount ?? 0);
            const lastUiIdx = uiRow?.lastUiIdx;
            if (
              uiCount < input.expectedUserInputs ||
              typeof lastUiIdx !== "number" ||
              lastUiIdx >= K
            ) {
              return { kind: "lagging" };
            }
            if (
              input.compaction === true &&
              queryCheckpointAfterInTx(db, lastUiIdx) === undefined
            ) {
              return { kind: "lagging" };
            }
            if (input.preSupersededIdx !== undefined) {
              const b1 = queryB1FailureInTx(db, input.preSupersededIdx, now);
              if (b1 !== undefined) {
                return {
                  kind: "b1_failed",
                  failure: b1.failure,
                  threadDisposition: b1.threadDisposition,
                };
              }
            }
          } else {
            if (input.slotIdleIdx === undefined || K <= input.slotIdleIdx) {
              return { kind: "lagging" };
            }
          }
          return { kind: "ready", idleIdx: K };
        },
      );
      return dbRes.ok ? dbRes.value : { kind: "error" };
    },
    catch: () => ({ kind: "error" as const }),
  }).pipe(
    Effect.timeoutOption(DISK_READ_TIMEOUT),
    Effect.orElseSucceed(() => Option.none<AntigravityDiskSandwichResult>()),
  );
  return Option.getOrElse(probed, (): AntigravityDiskSandwichResult => ({ kind: "error" }));
});

/** Counts existing `USER_INPUT` (`step_type = 14`) rows in `<sid>.db` before `runtime.prompt`. */
export const countAntigravityUserInputs = Effect.fn(
  "ForkAntigravityForegroundIdle.countUserInputs",
)(function* (
  state: AntigravityStateLocation,
  sessionId: string,
): Effect.fn.Return<number | undefined> {
  if (!NATIVE_SESSION_ID.test(sessionId)) return undefined;
  const result = yield* Effect.tryPromise({
    try: async (): Promise<number | undefined> => {
      const conversationsRoot = await antigravityStateContainer(state, "conversations");
      if (conversationsRoot === undefined) return undefined;
      const dbSegment = [`${sessionId}.db`];
      const dbFile = await antigravityManagedPath(conversationsRoot, dbSegment, "file");
      if (dbFile === undefined) {
        const present = await NodeFSP.lstat(NodePath.join(conversationsRoot, ...dbSegment)).then(
          () => true,
          () => false,
        );
        return present ? undefined : 0;
      }
      const res = withReadOnlySqlite(dbFile.path, dbFile.info, (db) => {
        const hasSteps =
          db
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
            .get() !== undefined;
        if (!hasSteps) return 0;
        const row = db
          .prepare("SELECT COUNT(*) AS count FROM steps WHERE step_type = ?")
          .get(USER_INPUT_STEP_TYPE) as { readonly count?: unknown } | undefined;
        return typeof row?.count === "number" ? row.count : Number(row?.count ?? 0);
      });
      return res.ok ? res.value : undefined;
    },
    catch: () => undefined,
  }).pipe(
    Effect.timeoutOption(DISK_READ_TIMEOUT),
    Effect.orElseSucceed(() => Option.none<number | undefined>()),
  );
  return Option.isSome(result) ? result.value : undefined;
});

/** Reads `<sid>.db` for the DONE CHECKPOINT ending the current `/compact` turn (plus B1 check). */
export const readAntigravityCompactionCheckpoint = Effect.fn(
  "ForkAntigravityForegroundIdle.readCompactionCheckpoint",
)(function* (input: {
  readonly state: AntigravityStateLocation;
  readonly sessionId: string;
  readonly expectedUserInputs: number;
  readonly preSupersededIdx?: number | undefined;
}): Effect.fn.Return<AntigravityCompactionCheckpointResult> {
  if (!NATIVE_SESSION_ID.test(input.sessionId)) return { kind: "missing" };
  const now = yield* DateTime.now;
  const result = yield* Effect.tryPromise({
    try: async (): Promise<AntigravityCompactionCheckpointResult> => {
      const dbFile = await resolveSessionStepsDb(input.state, input.sessionId);
      if (dbFile === undefined) return { kind: "missing" };
      const res = withReadOnlySqlite(
        dbFile.path,
        dbFile.info,
        (db): AntigravityCompactionCheckpointResult => {
          const hasSteps =
            db
              .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
              .get() !== undefined;
          if (!hasSteps) return { kind: "missing" };
          const uiRow = db
            .prepare(
              "SELECT COUNT(*) AS uiCount, MAX(idx) AS lastUiIdx FROM steps WHERE step_type = ?",
            )
            .get(USER_INPUT_STEP_TYPE) as
            | { readonly uiCount?: unknown; readonly lastUiIdx?: unknown }
            | undefined;
          const uiCount = Number(uiRow?.uiCount ?? 0);
          const lastUiIdx = uiRow?.lastUiIdx;
          if (uiCount < input.expectedUserInputs || typeof lastUiIdx !== "number") {
            return { kind: "missing" };
          }
          const checkpointIdx = queryCheckpointAfterInTx(db, lastUiIdx);
          if (checkpointIdx === undefined) return { kind: "missing" };
          if (input.preSupersededIdx !== undefined) {
            const b1 = queryB1FailureInTx(db, input.preSupersededIdx, now);
            if (b1 !== undefined) {
              return {
                kind: "b1_failed",
                failure: b1.failure,
                threadDisposition: b1.threadDisposition,
              };
            }
          }
          return { kind: "ready", checkpointIdx };
        },
      );
      return res.ok ? res.value : { kind: "missing" };
    },
    catch: () => ({ kind: "missing" as const }),
  }).pipe(
    Effect.timeoutOption(DISK_READ_TIMEOUT),
    Effect.orElseSucceed(() => Option.none<AntigravityCompactionCheckpointResult>()),
  );
  return Option.getOrElse(result, (): AntigravityCompactionCheckpointResult => ({
    kind: "missing",
  }));
});

/** Reads `conversation_summaries.db` row for Watchdog clean-retirement check (<= 1 s). */
export const readAntigravityConversationSummary = Effect.fn(
  "ForkAntigravityForegroundIdle.readConversationSummary",
)(function* (
  state: AntigravityStateLocation,
  sessionId: string,
): Effect.fn.Return<AntigravityConversationSummary | undefined> {
  if (!NATIVE_SESSION_ID.test(sessionId)) return undefined;
  const result = yield* Effect.tryPromise({
    try: async (): Promise<AntigravityConversationSummary | undefined> => {
      const summaryFile = await resolveConversationSummariesPath(state);
      if (summaryFile === undefined) return undefined;
      const summaryRes = readSummarySync(summaryFile.path, summaryFile.info, sessionId);
      return summaryRes.ok && summaryRes.summary !== null ? summaryRes.summary : undefined;
    },
    catch: () => undefined,
  }).pipe(
    Effect.timeoutOption(DISK_READ_TIMEOUT),
    Effect.orElseSucceed(() => Option.none<AntigravityConversationSummary | undefined>()),
  );
  return Option.isSome(result) ? result.value : undefined;
});

/**
 * Reads `<sid>.db` for any failure after `idleIdx` (step_type = 17) on settlement, Fence, or Watchdog.
 */
export const readAntigravityReleasedOutcome = Effect.fn(
  "ForkAntigravityForegroundIdle.readOutcome",
)(function* (input: {
  readonly state: AntigravityStateLocation;
  readonly sessionId: string;
  readonly idleIdx: number;
  readonly stopReason: EffectAcpSchema.StopReason;
  readonly retired?: boolean | undefined;
}): Effect.fn.Return<AntigravityReleasedOutcome> {
  const now = input.retired === true ? undefined : yield* DateTime.now;
  const fallback = (): AntigravityReleasedOutcome => {
    const typed = classifyAntigravityTurnFailure(input.stopReason, undefined, now);
    return typed === undefined
      ? { kind: "clean" }
      : { kind: "failed", failure: typed.failure, threadDisposition: typed.threadDisposition };
  };
  if (!NATIVE_SESSION_ID.test(input.sessionId)) return fallback();
  const result = yield* Effect.tryPromise({
    try: async (): Promise<AntigravityReleasedOutcome> => {
      const conversationsRoot = await antigravityStateContainer(input.state, "conversations");
      if (conversationsRoot === undefined) return fallback();
      const dbFile = await antigravityManagedPath(
        conversationsRoot,
        [`${input.sessionId}.db`],
        "file",
      );
      if (dbFile === undefined) return fallback();
      const res = withReadOnlySqlite(dbFile.path, dbFile.info, (db) => {
        const hasSteps =
          db
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
            .get() !== undefined;
        if (!hasSteps) return undefined;
        const hasStatus =
          db.prepare("SELECT 1 FROM pragma_table_info('steps') WHERE name = 'status'").get() !==
          undefined;
        const row = db
          .prepare(
            `SELECT step_type AS type, ${hasStatus ? "status" : "NULL"} AS status,
               substr(step_payload, 1, ?) AS payload
             FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1`,
          )
          .get(MAX_ERROR_PAYLOAD_BYTES, input.idleIdx) as
          | { readonly type?: unknown; readonly status?: unknown; readonly payload?: unknown }
          | undefined;
        const reachedModel =
          db
            .prepare("SELECT 1 FROM steps WHERE idx > ? AND step_type = ? LIMIT 1")
            .get(input.idleIdx, PLANNER_RESPONSE_STEP_TYPE) !== undefined;
        return toLastStep(row, reachedModel);
      });
      const step = res.ok ? res.value : undefined;
      const classified = classifyAntigravityTurnFailure(input.stopReason, step, now);
      return classified === undefined
        ? { kind: "clean" }
        : {
            kind: "failed",
            failure: classified.failure,
            threadDisposition: classified.threadDisposition,
          };
    },
    catch: () => fallback(),
  }).pipe(
    Effect.timeoutOption(DISK_READ_TIMEOUT),
    Effect.orElseSucceed(() => Option.none<AntigravityReleasedOutcome>()),
  );
  return Option.getOrElse(result, fallback);
});

/**
 * B1 check on settlement after `P2` superseded `P1`: inspects only the latest `<sid>.db` row in
 * `(preSupersededIdx, firstUserInputIdx)`; fails iff `step_type === 17` (ignores recovered `17->15`).
 */
export const readAntigravityB1Outcome = Effect.fn("ForkAntigravityForegroundIdle.readB1Outcome")(
  function* (input: {
    readonly state: AntigravityStateLocation;
    readonly sessionId: string;
    readonly preSupersededIdx: number;
  }): Effect.fn.Return<AntigravityReleasedOutcome> {
    if (!NATIVE_SESSION_ID.test(input.sessionId)) return { kind: "clean" };
    const now = yield* DateTime.now;
    const result = yield* Effect.tryPromise({
      try: async (): Promise<AntigravityReleasedOutcome> => {
        const conversationsRoot = await antigravityStateContainer(input.state, "conversations");
        if (conversationsRoot === undefined) return { kind: "clean" };
        const dbFile = await antigravityManagedPath(
          conversationsRoot,
          [`${input.sessionId}.db`],
          "file",
        );
        if (dbFile === undefined) return { kind: "clean" };
        const res = withReadOnlySqlite(dbFile.path, dbFile.info, (db) => {
          const hasSteps =
            db
              .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
              .get() !== undefined;
          if (!hasSteps) return undefined;
          return queryB1FailureInTx(db, input.preSupersededIdx, now);
        });
        if (!res.ok || res.value === undefined) return { kind: "clean" };
        return {
          kind: "failed",
          failure: res.value.failure,
          threadDisposition: res.value.threadDisposition,
        };
      },
      catch: () => ({ kind: "clean" as const }),
    }).pipe(
      Effect.timeoutOption(DISK_READ_TIMEOUT),
      Effect.orElseSucceed(() => Option.none<AntigravityReleasedOutcome>()),
    );
    return Option.getOrElse(result, (): AntigravityReleasedOutcome => ({ kind: "clean" }));
  },
);
