// oxlint-disable effecttsgo/node-builtin-import -- node:sqlite, fs, and lstat read native Antigravity state read-only.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { AcpAdapterFlavor } from "@t3tools/provider-acp/server/adapter";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  antigravityManagedPath,
  antigravityProfileRoot,
} from "../../provider/acp/AntigravityProfilePaths.ts";
import { classifyAntigravityTurnFailure } from "../../provider/acp/AntigravityTurnOutcome.ts";
import { protobufFields } from "../antigravityCliRuntime/antigravityCliRuntime.ts";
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

type Idle = NonNullable<AcpAdapterFlavor["foregroundIdleEarlyRelease"]>;
type DiskInput<K extends keyof Idle> = Omit<Parameters<Idle[K]>[0], "runtime"> & {
  readonly state: AntigravityStateLocation;
};
type ProbeResult = Effect.Success<ReturnType<Idle["probeDiskSandwich"]>>;
type CheckpointResult = Effect.Success<ReturnType<Idle["readCompactionCheckpoint"]>>;
type Outcome = Effect.Success<ReturnType<Idle["readOutcome"]>>;

type DatabaseFile = { readonly path: string; readonly info: NodeFS.Stats };

function withReadOnlySqlite<A>(
  file: DatabaseFile | undefined | null,
  read: (db: NodeSqlite.DatabaseSync) => A,
): A | undefined {
  if (!file) return undefined;
  using db = new NodeSqlite.DatabaseSync(file.path, { readOnly: true });
  db.exec("PRAGMA busy_timeout = 100; BEGIN");
  const value = read(db);
  const after = NodeFS.lstatSync(file.path);
  if (!after.isFile() || after.dev !== file.info.dev || after.ino !== file.info.ino)
    return undefined;
  db.exec("COMMIT");
  return value;
}

function boundedDiskRead<A>(read: () => Promise<A>, fallback: A): Effect.Effect<A> {
  return Effect.tryPromise({ try: read, catch: () => undefined }).pipe(
    Effect.timeout(DISK_READ_TIMEOUT),
    Effect.orElseSucceed(() => fallback),
  );
}

async function resolveConversationSummariesPath(state: AntigravityStateLocation) {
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

async function readSummary(state: AntigravityStateLocation, sessionId: string) {
  const file = await resolveConversationSummariesPath(state);
  return withReadOnlySqlite(file, (db) => {
    const row = db
      .prepare(
        "SELECT status, not_fully_idle, step_count FROM conversation_summaries WHERE conversation_id = ?",
      )
      .get(sessionId);
    if (row === undefined) return null;
    if (typeof row.status !== "string" || typeof row.step_count !== "number") return undefined;
    return {
      status: row.status,
      notFullyIdle: Number(row.not_fully_idle ?? 0),
      stepCount: row.step_count,
    };
  });
}

export async function checkAntigravityInboxFailClosed(
  brainRoot: string,
  sessionId: string,
): Promise<"none" | "unread" | "unknown"> {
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

  async function readInboxFile(name: string) {
    const file = await antigravityManagedPath(brainRoot, [...segments, name], "file");
    if (file === undefined || file.info.size > MAX_INBOX_FILE_BYTES) return undefined;
    return NodeFSP.readFile(file.path, "utf8").catch(() => undefined);
  }

  let readReceipts: Readonly<Record<string, boolean>> = {};
  if (entries.includes("read.json")) {
    const receipts = decodeReadReceipts(await readInboxFile("read.json"));
    if (Option.isNone(receipts)) return "unknown";
    readReceipts = receipts.value;
  }

  for (const name of messageNames) {
    if (readReceipts[name.slice(0, -5)] === true) continue;
    const decoded = decodeInboxMessage(await readInboxFile(name));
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
  if (transcript === undefined) return undefined;
  await using handle = await NodeFSP.open(
    transcript.path,
    NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
  );
  const stat = await handle.stat();
  if (!stat.isFile()) throw new Error("Invalid transcript file");
  for (const byteCap of [TRANSCRIPT_TAIL_BYTES, TRANSCRIPT_FALLBACK_TAIL_BYTES]) {
    const start = Math.max(0, stat.size - byteCap);
    const buffer = Buffer.alloc(stat.size - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    let end = bytesRead;
    while (end > 0 && (buffer[end - 1] === 0x0a || buffer[end - 1] === 0x0d)) {
      end -= 1;
    }
    if (end === 0) {
      if (start === 0) return undefined;
      continue;
    }
    const trimmed = buffer.subarray(0, end);
    const lastNewline = trimmed.lastIndexOf(0x0a);
    if (lastNewline === -1 && start > 0) continue;
    const line = trimmed.toString("utf8", lastNewline + 1);
    return Option.getOrUndefined(decodeTranscriptTailLine(line));
  }
  return undefined;
}

async function resolveSessionStepsDb(state: AntigravityStateLocation, sessionId: string) {
  const root = await antigravityStateContainer(state, "conversations");
  if (root === undefined) return undefined;
  const name = `${sessionId}.db`;
  const file = await antigravityManagedPath(root, [name], "file");
  if (file !== undefined) return file;
  // Only a missing database means a new session with zero inputs.
  return NodeFSP.lstat(NodePath.join(root, name)).then(
    () => undefined,
    (error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? null : undefined),
  );
}

function readTerminalError(db: NodeSqlite.DatabaseSync, after: number, before?: number) {
  const range = before === undefined ? "idx > ?" : "idx > ? AND idx < ?";
  const bounds = before === undefined ? [after] : [after, before];
  const row = db
    .prepare(
      `SELECT step_type AS type, status, substr(step_payload, 1, ?) AS payload
       FROM steps WHERE ${range} ORDER BY idx DESC LIMIT 1`,
    )
    .get(MAX_ERROR_PAYLOAD_BYTES, ...bounds);
  if (row?.type !== ERROR_STEP_TYPE) return undefined;
  const reachedModel =
    db
      .prepare(`SELECT 1 FROM steps WHERE ${range} AND step_type = ? LIMIT 1`)
      .get(...bounds, PLANNER_RESPONSE_STEP_TYPE) !== undefined;
  return {
    type: row.type,
    status: typeof row.status === "number" ? row.status : null,
    payload: row.payload instanceof Uint8Array ? row.payload : null,
    reachedModel,
    lostStreamAt: undefined,
    repeatedStreamEof: false,
    promptFinished: false,
    blankReply: false,
  };
}

function queryB1FailureInTx(
  db: NodeSqlite.DatabaseSync,
  preSupersededIdx: number | undefined,
  now: DateTime.Utc,
) {
  if (preSupersededIdx === undefined) return undefined;
  const firstInput = db
    .prepare("SELECT MIN(idx) AS idx FROM steps WHERE idx > ? AND step_type = ?")
    .get(preSupersededIdx, USER_INPUT_STEP_TYPE)?.idx;
  if (typeof firstInput !== "number") return undefined;
  const step = readTerminalError(db, preSupersededIdx, firstInput);
  const classified = classifyAntigravityTurnFailure("end_turn", step, now);
  if (classified === undefined) return undefined;
  return {
    kind: "b1_failed" as const,
    failure: classified.failure,
    threadDisposition: classified.threadDisposition,
  };
}

function lastUserInput(db: NodeSqlite.DatabaseSync, expected: number) {
  const idx = db
    .prepare("SELECT MAX(idx) AS idx FROM steps WHERE step_type = ? HAVING COUNT(*) >= ?")
    .get(USER_INPUT_STEP_TYPE, expected)?.idx;
  return typeof idx === "number" ? idx : undefined;
}

function queryCheckpointAfterInTx(db: NodeSqlite.DatabaseSync, idx: number) {
  const checkpoint = db
    .prepare("SELECT MIN(idx) AS idx FROM steps WHERE idx > ? AND step_type = ? AND status = ?")
    .get(idx, CHECKPOINT_STEP_TYPE, DONE_STEP_STATUS)?.idx;
  return typeof checkpoint === "number" ? checkpoint : undefined;
}

/** Check steps last so a wake that races the summary, inbox or transcript blocks release. */
export const probeAntigravityForegroundIdleDisk = Effect.fn(
  "ForkAntigravityForegroundIdle.probeDiskSandwich",
)(function* (input: DiskInput<"probeDiskSandwich">): Effect.fn.Return<ProbeResult> {
  if (!NATIVE_SESSION_ID.test(input.sessionId)) return { kind: "error" };
  const now = yield* DateTime.now;
  return yield* boundedDiskRead<ProbeResult>(
    async () => {
      const summary = await readSummary(input.state, input.sessionId);
      if (summary === undefined) return { kind: "error" };
      if (
        summary === null ||
        summary.status !== CASCADE_IDLE_STATUS ||
        summary.notFullyIdle !== 1 ||
        summary.stepCount <= 0
      ) {
        return { kind: "lagging" };
      }

      const brainRoot = await antigravityStateContainer(input.state, "brain");
      if (brainRoot === undefined) return { kind: "error" };
      const inbox = await checkAntigravityInboxFailClosed(brainRoot, input.sessionId);
      if (inbox === "unknown") return { kind: "error" };
      if (inbox === "unread") return { kind: "lagging" };

      const step = await readTranscriptTailStep(brainRoot, input.sessionId);
      if (
        !step ||
        step.status !== "DONE" ||
        step.tool_calls?.length ||
        step.step_index + 1 !== summary.stepCount
      ) {
        return { kind: "lagging" };
      }
      if (step.type !== "PLANNER_RESPONSE" && !(input.compaction && step.type === "CHECKPOINT")) {
        return { kind: "lagging" };
      }
      const idleIdx = step.step_index;

      const file = await resolveSessionStepsDb(input.state, input.sessionId);
      return (
        withReadOnlySqlite(file, (db): ProbeResult => {
          const tip = db
            .prepare("SELECT idx, step_type, status FROM steps ORDER BY idx DESC LIMIT 1")
            .get();
          if (
            tip?.idx !== idleIdx ||
            tip.status !== DONE_STEP_STATUS ||
            (tip.step_type !== PLANNER_RESPONSE_STEP_TYPE &&
              !(input.compaction && tip.step_type === CHECKPOINT_STEP_TYPE))
          ) {
            return { kind: "lagging" };
          }
          if (input.turnKind === "user") {
            if (input.expectedUserInputs === undefined) return { kind: "error" };
            const lastInput = lastUserInput(db, input.expectedUserInputs);
            if (lastInput === undefined || lastInput >= idleIdx) return { kind: "lagging" };
            if (input.compaction && queryCheckpointAfterInTx(db, lastInput) === undefined) {
              return { kind: "lagging" };
            }
            const failure = queryB1FailureInTx(db, input.preSupersededIdx, now);
            if (failure) return failure;
          } else if (input.slotIdleIdx === undefined || idleIdx <= input.slotIdleIdx) {
            return { kind: "lagging" };
          }
          return { kind: "ready", idleIdx };
        }) ?? { kind: "error" }
      );
    },
    { kind: "error" },
  );
});

/** Counts existing `USER_INPUT` (`step_type = 14`) rows in `<sid>.db` before `runtime.prompt`. */
export const countAntigravityUserInputs = Effect.fn(
  "ForkAntigravityForegroundIdle.countUserInputs",
)(function* (
  state: AntigravityStateLocation,
  sessionId: string,
): Effect.fn.Return<number | undefined> {
  if (!NATIVE_SESSION_ID.test(sessionId)) return undefined;
  return yield* boundedDiskRead(async () => {
    const file = await resolveSessionStepsDb(state, sessionId);
    if (file === null) return 0;
    return withReadOnlySqlite(file, (db) => {
      const hasSteps = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
        .get();
      if (!hasSteps) return 0;
      const row = db
        .prepare("SELECT COUNT(*) AS count FROM steps WHERE step_type = ?")
        .get(USER_INPUT_STEP_TYPE);
      return Number(row?.count);
    });
  }, undefined);
});

/** Reads `<sid>.db` for the DONE CHECKPOINT ending the current `/compact` turn (plus B1 check). */
export const readAntigravityCompactionCheckpoint = Effect.fn(
  "ForkAntigravityForegroundIdle.readCompactionCheckpoint",
)(function* (input: DiskInput<"readCompactionCheckpoint">): Effect.fn.Return<CheckpointResult> {
  if (!NATIVE_SESSION_ID.test(input.sessionId)) return { kind: "missing" };
  const now = yield* DateTime.now;
  return yield* boundedDiskRead<CheckpointResult>(
    async () => {
      const file = await resolveSessionStepsDb(input.state, input.sessionId);
      return (
        withReadOnlySqlite(file, (db): CheckpointResult => {
          const lastInput = lastUserInput(db, input.expectedUserInputs);
          if (lastInput === undefined) return { kind: "missing" };
          const checkpointIdx = queryCheckpointAfterInTx(db, lastInput);
          if (checkpointIdx === undefined) return { kind: "missing" };
          return (
            queryB1FailureInTx(db, input.preSupersededIdx, now) ?? { kind: "ready", checkpointIdx }
          );
        }) ?? { kind: "missing" }
      );
    },
    { kind: "missing" },
  );
});

/**
 * The summary the session's latest compaction wrote. ACP reports only its token usage. The
 * checkpoint step holds it in field 30 -> field 5, beside the media the session keeps.
 */
export const readAntigravityCompactionSummary = Effect.fn(
  "ForkAntigravityForegroundIdle.readCompactionSummary",
)(function* (
  state: AntigravityStateLocation,
  sessionId: string,
  options?: { readonly afterIdx?: number },
) {
  if (!NATIVE_SESSION_ID.test(sessionId)) return undefined;
  const payload = yield* boundedDiskRead(async () => {
    const file = await resolveSessionStepsDb(state, sessionId);
    return withReadOnlySqlite(file, (db) => {
      const floor =
        options?.afterIdx ??
        (() => {
          const idx = db
            .prepare("SELECT MAX(idx) AS idx FROM steps WHERE step_type = ?")
            .get(USER_INPUT_STEP_TYPE)?.idx;
          return typeof idx === "number" ? idx : undefined;
        })();
      if (floor === undefined) return undefined;
      return db
        .prepare(
          "SELECT step_payload AS payload FROM steps WHERE idx > ? AND step_type = ? AND status = ? ORDER BY idx DESC LIMIT 1",
        )
        .get(floor, CHECKPOINT_STEP_TYPE, DONE_STEP_STATUS)?.payload;
    });
  }, undefined);
  if (!(payload instanceof Uint8Array)) return undefined;
  const checkpoint = protobufFields(payload).find(({ number }) => number === 30);
  const summary = checkpoint && protobufFields(checkpoint.bytes).find(({ number }) => number === 5);
  return (
    summary &&
    Buffer.from(summary.bytes)
      .toString("utf8")
      .replace(/^\s*<summary>|<\/summary>\s*$/g, "")
      .trim()
  );
});

/** Reads `conversation_summaries.db` row for Watchdog clean-retirement check (<= 1 s). */
export const readAntigravityConversationSummary = Effect.fn(
  "ForkAntigravityForegroundIdle.readConversationSummary",
)(function* (state: AntigravityStateLocation, sessionId: string) {
  if (!NATIVE_SESSION_ID.test(sessionId)) return undefined;
  return yield* boundedDiskRead(
    async () => (await readSummary(state, sessionId)) ?? undefined,
    undefined,
  );
});

/**
 * Reads `<sid>.db` for any failure after `idleIdx` (step_type = 17) on settlement, Fence, or Watchdog.
 */
export const readAntigravityReleasedOutcome = Effect.fn(
  "ForkAntigravityForegroundIdle.readOutcome",
)(function* (input: DiskInput<"readOutcome">): Effect.fn.Return<Outcome> {
  const now = input.retired === true ? undefined : yield* DateTime.now;
  const step = yield* boundedDiskRead(async () => {
    if (!NATIVE_SESSION_ID.test(input.sessionId)) return undefined;
    const file = await resolveSessionStepsDb(input.state, input.sessionId);
    return withReadOnlySqlite(file, (db) => readTerminalError(db, input.idleIdx));
  }, undefined);
  const classified = classifyAntigravityTurnFailure(input.stopReason, step, now);
  return classified === undefined
    ? { kind: "clean" }
    : {
        kind: "failed",
        failure: classified.failure,
        threadDisposition: classified.threadDisposition,
      };
});

/**
 * B1 check on settlement after `P2` superseded `P1`: inspects only the latest `<sid>.db` row in
 * `(preSupersededIdx, firstUserInputIdx)`; fails iff `step_type === 17` (ignores recovered `17->15`).
 */
export const readAntigravityB1Outcome = Effect.fn("ForkAntigravityForegroundIdle.readB1Outcome")(
  function* (input: DiskInput<"readB1Outcome">): Effect.fn.Return<Outcome> {
    if (!NATIVE_SESSION_ID.test(input.sessionId)) return { kind: "clean" };
    const now = yield* DateTime.now;
    const failure = yield* boundedDiskRead(async () => {
      const file = await resolveSessionStepsDb(input.state, input.sessionId);
      return withReadOnlySqlite(file, (db) => queryB1FailureInTx(db, input.preSupersededIdx, now));
    }, undefined);
    return failure ? { ...failure, kind: "failed" } : { kind: "clean" };
  },
);
