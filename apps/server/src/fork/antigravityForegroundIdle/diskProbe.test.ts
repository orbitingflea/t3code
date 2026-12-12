// oxlint-disable effecttsgo/node-builtin-import -- tests create temporary SQLite and filesystem fixtures.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import * as Effect from "effect/Effect";

import type { AntigravityStateLocation } from "../antigravityCliRuntime/antigravityStateContainer.ts";
import {
  checkAntigravityInboxFailClosed,
  countAntigravityUserInputs,
  probeAntigravityForegroundIdleDisk,
  readAntigravityB1Outcome,
  readAntigravityCompactionCheckpoint,
  readAntigravityConversationSummary,
  readAntigravityReleasedOutcome,
} from "./diskProbe.ts";
import {
  antigravityAwaitedToolOutlivesPrompt,
  antigravityToolDaemonOutlivesPrompt,
} from "./toolClassification.ts";

interface StepRow {
  readonly idx: number;
  readonly stepType: number;
  readonly status: number;
  readonly payload?: string | Uint8Array | null;
}

function makeFixture(appFolder: "antigravity-acp" | "antigravity-cli" = "antigravity-acp") {
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agy-fg-")));
  const base = NodePath.join(root, appFolder);
  const conversationsDir = NodePath.join(base, "conversations");
  const brainDir = NodePath.join(base, "brain");
  NodeFS.mkdirSync(conversationsDir, { recursive: true });
  NodeFS.mkdirSync(brainDir, { recursive: true });
  const state: AntigravityStateLocation = { root, appFolder };

  const writeSummary = (
    sessionId: string,
    row: { readonly status: string; readonly notFullyIdle: number; readonly stepCount: number },
  ) => {
    const dbPath = NodePath.join(base, "conversation_summaries.db");
    const db = new NodeSqlite.DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          status TEXT NOT NULL DEFAULT "",
          not_fully_idle NUMERIC NOT NULL DEFAULT 0,
          step_count INTEGER NOT NULL DEFAULT 0
        );
      `);
      db.prepare(
        `INSERT OR REPLACE INTO conversation_summaries (conversation_id, status, not_fully_idle, step_count)
         VALUES (?, ?, ?, ?)`,
      ).run(sessionId, row.status, row.notFullyIdle, row.stepCount);
    } finally {
      db.close();
    }
  };

  const writeSteps = (sessionId: string, rows: ReadonlyArray<StepRow>) => {
    const dbPath = NodePath.join(conversationsDir, `${sessionId}.db`);
    const db = new NodeSqlite.DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS steps (
          idx INTEGER PRIMARY KEY,
          step_type INTEGER NOT NULL,
          status INTEGER,
          step_payload BLOB
        );
        DELETE FROM steps;
      `);
      const insert = db.prepare(
        "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
      );
      for (const row of rows) {
        const bytes =
          row.payload === undefined || row.payload === null
            ? null
            : typeof row.payload === "string"
              ? Buffer.from(row.payload, "utf8")
              : row.payload;
        insert.run(row.idx, row.stepType, row.status, bytes);
      }
    } finally {
      db.close();
    }
  };

  const writeTranscript = (sessionId: string, lines: ReadonlyArray<unknown>) => {
    const logsDir = NodePath.join(brainDir, sessionId, ".system_generated", "logs");
    NodeFS.mkdirSync(logsDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(logsDir, "transcript.jsonl"),
      `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
      "utf8",
    );
  };

  const messagesDir = (sessionId: string) =>
    NodePath.join(brainDir, sessionId, ".system_generated", "messages");

  const cleanup = () => {
    NodeFS.rmSync(root, { recursive: true, force: true });
  };

  return {
    root,
    base,
    brainDir,
    conversationsDir,
    state,
    writeSummary,
    writeSteps,
    writeTranscript,
    messagesDir,
    cleanup,
  };
}

describe("antigravity tool classification", () => {
  it("splits awaited tools, daemons, run_workflow, and foreground tools", () => {
    const tool = (overrides: Partial<AcpToolCallState>): AcpToolCallState => ({
      toolCallId: "t1",
      data: { toolCallId: "t1" },
      ...overrides,
    });

    const bgCmd = tool({
      kind: "execute",
      title: "Run cmd",
      data: { toolCallId: "t1", rawInput: { IsDaemon: false } },
    });
    const daemonCmd = tool({
      kind: "execute",
      title: "Run server",
      data: { toolCallId: "t1", rawInput: { IsDaemon: true } },
    });
    const awaitedSched = tool({
      kind: "other",
      title: "Run schedule",
      data: { toolCallId: "t1", rawInput: { IsDaemon: false } },
    });
    const daemonSched = tool({
      kind: "other",
      title: "Running schedule",
      data: { toolCallId: "t1", rawInput: { IsDaemon: true } },
    });
    const workflow = tool({
      kind: "other",
      title: "Run run_workflow",
      data: { toolCallId: "t1", rawInput: {} },
    });
    const readFile = tool({
      kind: "read",
      title: "Read file",
      data: { toolCallId: "t1", rawInput: { IsDaemon: true } },
    });

    assert.isTrue(antigravityAwaitedToolOutlivesPrompt(bgCmd));
    assert.isFalse(antigravityToolDaemonOutlivesPrompt(bgCmd));

    assert.isFalse(antigravityAwaitedToolOutlivesPrompt(daemonCmd));
    assert.isTrue(antigravityToolDaemonOutlivesPrompt(daemonCmd));

    assert.isTrue(antigravityAwaitedToolOutlivesPrompt(awaitedSched));
    assert.isFalse(antigravityToolDaemonOutlivesPrompt(awaitedSched));

    assert.isFalse(antigravityAwaitedToolOutlivesPrompt(daemonSched));
    assert.isTrue(antigravityToolDaemonOutlivesPrompt(daemonSched));

    assert.isTrue(antigravityAwaitedToolOutlivesPrompt(workflow));
    assert.isFalse(antigravityToolDaemonOutlivesPrompt(workflow));

    assert.isFalse(antigravityAwaitedToolOutlivesPrompt(readFile));
    assert.isFalse(antigravityToolDaemonOutlivesPrompt(readFile));
  });
});

describe("antigravity foreground-idle disk sandwich & outcome readers", () => {
  it.effect("accepts clean simultaneous idle-wait (A->B->C->D) on both acp and cli layouts", () =>
    Effect.gen(function* () {
      for (const appFolder of ["antigravity-acp", "antigravity-cli"] as const) {
        const fx = makeFixture(appFolder);
        try {
          const sid = "sess-clean-1";
          fx.writeSummary(sid, {
            status: "CASCADE_RUN_STATUS_IDLE",
            notFullyIdle: 1,
            stepCount: 4,
          });
          fx.writeTranscript(sid, [
            { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [] },
          ]);
          fx.writeSteps(sid, [
            { idx: 0, stepType: 14, status: 3 },
            { idx: 1, stepType: 15, status: 3 },
            { idx: 2, stepType: 100, status: 2 },
            { idx: 3, stepType: 15, status: 3 },
          ]);

          const count = yield* countAntigravityUserInputs(fx.state, sid);
          assert.strictEqual(count, 1);

          const res = yield* probeAntigravityForegroundIdleDisk({
            state: fx.state,
            sessionId: sid,
            turnKind: "user",
            expectedUserInputs: 1,
          });
          assert.deepEqual(res, { kind: "ready", idleIdx: 3 });

          const summary = yield* readAntigravityConversationSummary(fx.state, sid);
          assert.deepEqual(summary, {
            status: "CASCADE_RUN_STATUS_IDLE",
            notFullyIdle: 1,
            stepCount: 4,
          });
        } finally {
          fx.cleanup();
        }
      }
    }),
  );

  it.effect(
    "blocks on Stop hook RUNNING summary, stale step_count, pre-D wake, and P2/steer USER_INPUT lag",
    () =>
      Effect.gen(function* () {
        const fx = makeFixture();
        try {
          const sid = "sess-races";
          fx.writeTranscript(sid, [
            { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [] },
          ]);
          fx.writeSteps(sid, [
            { idx: 0, stepType: 14, status: 3 },
            { idx: 3, stepType: 15, status: 3 },
          ]);

          // Stop hook active: summary is RUNNING
          fx.writeSummary(sid, {
            status: "CASCADE_RUN_STATUS_RUNNING",
            notFullyIdle: 1,
            stepCount: 4,
          });
          assert.deepEqual(
            yield* probeAntigravityForegroundIdleDisk({
              state: fx.state,
              sessionId: sid,
              turnKind: "user",
              expectedUserInputs: 1,
            }),
            { kind: "lagging" },
          );

          // Stale P1 summary (step_count=4) while transcript advanced to K=5
          fx.writeSummary(sid, {
            status: "CASCADE_RUN_STATUS_IDLE",
            notFullyIdle: 1,
            stepCount: 4,
          });
          fx.writeTranscript(sid, [
            { step_index: 5, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [] },
          ]);
          assert.deepEqual(
            yield* probeAntigravityForegroundIdleDisk({
              state: fx.state,
              sessionId: sid,
              turnKind: "user",
              expectedUserInputs: 1,
            }),
            { kind: "lagging" },
          );

          // Sol #2 non-atomic wake: inbox already consumed, summary lags at (IDLE, 4),
          // transcript still at 3, but <sid>.db already appended SYSTEM_MESSAGE at idx=4!
          fx.writeSummary(sid, {
            status: "CASCADE_RUN_STATUS_IDLE",
            notFullyIdle: 1,
            stepCount: 4,
          });
          fx.writeTranscript(sid, [
            { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [] },
          ]);
          fx.writeSteps(sid, [
            { idx: 0, stepType: 14, status: 3 },
            { idx: 3, stepType: 15, status: 3 },
            { idx: 4, stepType: 101, status: 3 },
          ]);
          assert.deepEqual(
            yield* probeAntigravityForegroundIdleDisk({
              state: fx.state,
              sessionId: sid,
              turnKind: "user",
              expectedUserInputs: 1,
            }),
            { kind: "lagging" },
          );

          // P2 / steer stale summary: COUNT(14)=1 < expectedUserInputs=2
          fx.writeSteps(sid, [
            { idx: 0, stepType: 14, status: 3 },
            { idx: 3, stepType: 15, status: 3 },
          ]);
          assert.deepEqual(
            yield* probeAntigravityForegroundIdleDisk({
              state: fx.state,
              sessionId: sid,
              turnKind: "user",
              expectedUserInputs: 2,
            }),
            { kind: "lagging" },
          );

          // R_wake requires K > slotIdleIdx
          assert.deepEqual(
            yield* probeAntigravityForegroundIdleDisk({
              state: fx.state,
              sessionId: sid,
              turnKind: "rwake",
              slotIdleIdx: 3,
            }),
            { kind: "lagging" },
          );
          assert.deepEqual(
            yield* probeAntigravityForegroundIdleDisk({
              state: fx.state,
              sessionId: sid,
              turnKind: "rwake",
              slotIdleIdx: 2,
            }),
            { kind: "ready", idleIdx: 3 },
          );
        } finally {
          fx.cleanup();
        }
      }),
  );

  it.effect(
    "fails closed on >256 inbox files, torn read.json, symlinks, and unread HIGH messages",
    () =>
      Effect.gen(function* () {
        const fx = makeFixture();
        try {
          const sid = "sess-inbox";
          // ENOENT -> "none"
          assert.strictEqual(
            yield* Effect.promise(() => checkAntigravityInboxFailClosed(fx.brainDir, sid)),
            "none",
          );

          const dir = fx.messagesDir(sid);
          NodeFS.mkdirSync(dir, { recursive: true });
          // Low-priority unread -> "none"
          NodeFS.writeFileSync(
            NodePath.join(dir, "m1.json"),
            JSON.stringify({ id: "m1", priority: "MESSAGE_PRIORITY_LOW" }),
          );
          assert.strictEqual(
            yield* Effect.promise(() => checkAntigravityInboxFailClosed(fx.brainDir, sid)),
            "none",
          );

          // High-priority unread -> "unread"
          NodeFS.writeFileSync(
            NodePath.join(dir, "m2.json"),
            JSON.stringify({ id: "m2", priority: "MESSAGE_PRIORITY_HIGH" }),
          );
          assert.strictEqual(
            yield* Effect.promise(() => checkAntigravityInboxFailClosed(fx.brainDir, sid)),
            "unread",
          );

          // Read receipt marks m2 read -> "none"
          NodeFS.writeFileSync(NodePath.join(dir, "read.json"), JSON.stringify({ m2: true }));
          assert.strictEqual(
            yield* Effect.promise(() => checkAntigravityInboxFailClosed(fx.brainDir, sid)),
            "none",
          );

          // Torn read.json -> "unknown" (fail closed!)
          NodeFS.writeFileSync(NodePath.join(dir, "read.json"), "{torn");
          assert.strictEqual(
            yield* Effect.promise(() => checkAntigravityInboxFailClosed(fx.brainDir, sid)),
            "unknown",
          );

          // >256 message files -> "unknown" (fail closed!)
          NodeFS.writeFileSync(NodePath.join(dir, "read.json"), JSON.stringify({}));
          for (let i = 0; i <= 256; i++) {
            NodeFS.writeFileSync(
              NodePath.join(dir, `msg_${i}.json`),
              JSON.stringify({ id: `msg_${i}`, priority: "MESSAGE_PRIORITY_LOW" }),
            );
          }
          assert.strictEqual(
            yield* Effect.promise(() => checkAntigravityInboxFailClosed(fx.brainDir, sid)),
            "unknown",
          );

          // Symlinked messages dir -> "unknown"
          const sidLink = "sess-link";
          const parent = NodePath.join(fx.brainDir, sidLink, ".system_generated");
          NodeFS.mkdirSync(parent, { recursive: true });
          NodeFS.symlinkSync(dir, NodePath.join(parent, "messages"));
          assert.strictEqual(
            yield* Effect.promise(() => checkAntigravityInboxFailClosed(fx.brainDir, sidLink)),
            "unknown",
          );
        } finally {
          fx.cleanup();
        }
      }),
  );

  it.effect(
    "checks B1 latest row only (ignores recovered 17->15, catches terminal 17) and classifies silent 429/400",
    () =>
      Effect.gen(function* () {
        const fx = makeFixture();
        try {
          const sid = "sess-b1";
          // Recovered 17 -> 15 in (3, 6) must NOT fail P2!
          fx.writeSteps(sid, [
            { idx: 0, stepType: 14, status: 3 },
            { idx: 3, stepType: 15, status: 3 },
            {
              idx: 4,
              stepType: 17,
              status: 3,
              payload: "RESOURCE_EXHAUSTED (code 429): Quota exhausted. reason:QUOTA_EXHAUSTED",
            },
            { idx: 5, stepType: 15, status: 3 },
            { idx: 6, stepType: 14, status: 3 },
            { idx: 7, stepType: 15, status: 3 },
          ]);
          assert.deepEqual(
            yield* readAntigravityB1Outcome({
              state: fx.state,
              sessionId: sid,
              preSupersededIdx: 3,
            }),
            { kind: "clean" },
          );

          // Terminal 17 at idx=5 before P2 USER_INPUT at idx=6 MUST fail!
          fx.writeSteps(sid, [
            { idx: 0, stepType: 14, status: 3 },
            { idx: 3, stepType: 15, status: 3 },
            { idx: 4, stepType: 101, status: 3 },
            {
              idx: 5,
              stepType: 17,
              status: 3,
              payload: "RESOURCE_EXHAUSTED (code 429): Quota exhausted. reason:QUOTA_EXHAUSTED",
            },
            { idx: 6, stepType: 14, status: 3 },
            { idx: 7, stepType: 15, status: 3 },
          ]);
          const b1Err = yield* readAntigravityB1Outcome({
            state: fx.state,
            sessionId: sid,
            preSupersededIdx: 3,
          });
          assert.strictEqual(b1Err.kind, "failed");
          if (b1Err.kind === "failed") {
            assert.strictEqual(b1Err.failure.class, "usage_limit");
            assert.strictEqual(b1Err.threadDisposition, "reusable");
          }

          // Silent 400 INVALID_THINKING_SIGNATURE on end_turn -> broken!
          fx.writeSteps(sid, [
            { idx: 3, stepType: 15, status: 3 },
            { idx: 4, stepType: 101, status: 3 },
            {
              idx: 5,
              stepType: 17,
              status: 3,
              payload:
                "INVALID_ARGUMENT (code 400): messages.1.content.0.thinking.signature: Field required",
            },
          ]);
          const broken = yield* readAntigravityReleasedOutcome({
            state: fx.state,
            sessionId: sid,
            idleIdx: 3,
            stopReason: "end_turn",
          });
          assert.strictEqual(broken.kind, "failed");
          if (broken.kind === "failed") {
            assert.strictEqual(broken.failure.code, "INVALID_THINKING_SIGNATURE");
            assert.strictEqual(broken.threadDisposition, "broken");
          }
        } finally {
          fx.cleanup();
        }
      }),
  );

  it.effect(
    "accepts DONE CHECKPOINT only for compaction turns, handles wake-during-compaction, and rejects RUNNING summary or missing CHECKPOINT",
    () =>
      Effect.gen(function* () {
        const fx = makeFixture();
        try {
          const sid = "sess-compact";

          // 1) Normal /compact completion: CHECKPOINT tip (step_type 23, status 3) after USER_INPUT (14).
          fx.writeSummary(sid, {
            status: "CASCADE_RUN_STATUS_IDLE",
            notFullyIdle: 1,
            stepCount: 6,
          });
          fx.writeTranscript(sid, [{ step_index: 5, type: "CHECKPOINT", status: "DONE" }]);
          fx.writeSteps(sid, [
            { idx: 0, stepType: 14, status: 3 },
            { idx: 1, stepType: 15, status: 3 },
            { idx: 2, stepType: 100, status: 2 },
            { idx: 3, stepType: 15, status: 3 },
            { idx: 4, stepType: 14, status: 3 },
            { idx: 5, stepType: 23, status: 3 },
          ]);

          // Compaction turn accepts CHECKPOINT tip.
          assert.deepEqual(
            yield* probeAntigravityForegroundIdleDisk({
              state: fx.state,
              sessionId: sid,
              turnKind: "user",
              compaction: true,
              expectedUserInputs: 2,
            }),
            { kind: "ready", idleIdx: 5 },
          );

          // Normal reply turn rejects CHECKPOINT tip.
          assert.deepEqual(
            yield* probeAntigravityForegroundIdleDisk({
              state: fx.state,
              sessionId: sid,
              turnKind: "user",
              compaction: false,
              expectedUserInputs: 2,
            }),
            { kind: "lagging" },
          );

          // 2) CHECKPOINT tip while cascade summary is still RUNNING returns lagging.
          fx.writeSummary(sid, {
            status: "CASCADE_RUN_STATUS_RUNNING",
            notFullyIdle: 1,
            stepCount: 6,
          });
          assert.deepEqual(
            yield* probeAntigravityForegroundIdleDisk({
              state: fx.state,
              sessionId: sid,
              turnKind: "user",
              compaction: true,
              expectedUserInputs: 2,
            }),
            { kind: "lagging" },
          );

          // 3) Wake arrives during compaction: CHECKPOINT DONE at 5, SYSTEM_MESSAGE at 6, PLANNER_RESPONSE DONE at 7.
          fx.writeSummary(sid, {
            status: "CASCADE_RUN_STATUS_IDLE",
            notFullyIdle: 1,
            stepCount: 8,
          });
          fx.writeTranscript(sid, [
            { step_index: 7, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [] },
          ]);
          fx.writeSteps(sid, [
            { idx: 0, stepType: 14, status: 3 },
            { idx: 3, stepType: 15, status: 3 },
            { idx: 4, stepType: 14, status: 3 },
            { idx: 5, stepType: 23, status: 3 },
            { idx: 6, stepType: 101, status: 3 },
            { idx: 7, stepType: 15, status: 3 },
          ]);
          assert.deepEqual(
            yield* probeAntigravityForegroundIdleDisk({
              state: fx.state,
              sessionId: sid,
              turnKind: "user",
              compaction: true,
              expectedUserInputs: 2,
            }),
            { kind: "ready", idleIdx: 7 },
          );

          // 4) Failed /compact (no DONE CHECKPOINT after lastUiIdx=4, even if wake produced PLANNER_RESPONSE at 7) -> lagging.
          fx.writeSteps(sid, [
            { idx: 0, stepType: 14, status: 3 },
            { idx: 3, stepType: 15, status: 3 },
            { idx: 4, stepType: 14, status: 3 },
            { idx: 5, stepType: 17, status: 3 },
            { idx: 6, stepType: 101, status: 3 },
            { idx: 7, stepType: 15, status: 3 },
          ]);
          assert.deepEqual(
            yield* probeAntigravityForegroundIdleDisk({
              state: fx.state,
              sessionId: sid,
              turnKind: "user",
              compaction: true,
              expectedUserInputs: 2,
            }),
            { kind: "lagging" },
          );

          // 5) Non-DONE CHECKPOINT (status=2) after lastUiIdx=4 also returns lagging.
          fx.writeSteps(sid, [
            { idx: 0, stepType: 14, status: 3 },
            { idx: 3, stepType: 15, status: 3 },
            { idx: 4, stepType: 14, status: 3 },
            { idx: 5, stepType: 23, status: 2 },
            { idx: 6, stepType: 101, status: 3 },
            { idx: 7, stepType: 15, status: 3 },
          ]);
          assert.deepEqual(
            yield* probeAntigravityForegroundIdleDisk({
              state: fx.state,
              sessionId: sid,
              turnKind: "user",
              compaction: true,
              expectedUserInputs: 2,
            }),
            { kind: "lagging" },
          );
        } finally {
          fx.cleanup();
        }
      }),
  );

  it.effect(
    "readAntigravityCompactionCheckpoint returns DONE CHECKPOINT idx, rejects missing/failed/pending checkpoints, and catches B1 failures",
    () =>
      Effect.gen(function* () {
        const fx = makeFixture();
        try {
          const sid = "sess-compact-cp";

          // Missing before /compact USER_INPUT or before CHECKPOINT DONE.
          fx.writeSteps(sid, [
            { idx: 0, stepType: 14, status: 3 },
            { idx: 3, stepType: 15, status: 3 },
            { idx: 4, stepType: 14, status: 3 },
            { idx: 5, stepType: 23, status: 2 },
          ]);
          assert.deepEqual(
            yield* readAntigravityCompactionCheckpoint({
              state: fx.state,
              sessionId: sid,
              expectedUserInputs: 2,
            }),
            { kind: "missing" },
          );

          // Failed /compact (step 17, no DONE CHECKPOINT) -> missing.
          fx.writeSteps(sid, [
            { idx: 0, stepType: 14, status: 3 },
            { idx: 3, stepType: 15, status: 3 },
            { idx: 4, stepType: 14, status: 3 },
            { idx: 5, stepType: 17, status: 3 },
            { idx: 6, stepType: 101, status: 3 },
            { idx: 7, stepType: 15, status: 3 },
          ]);
          assert.deepEqual(
            yield* readAntigravityCompactionCheckpoint({
              state: fx.state,
              sessionId: sid,
              expectedUserInputs: 2,
            }),
            { kind: "missing" },
          );

          // DONE CHECKPOINT followed by wake steps -> returns the CHECKPOINT idx (5), even with no preSupersededIdx.
          fx.writeSteps(sid, [
            { idx: 0, stepType: 14, status: 3 },
            { idx: 3, stepType: 15, status: 3 },
            { idx: 4, stepType: 14, status: 3 },
            { idx: 5, stepType: 23, status: 3 },
            { idx: 6, stepType: 101, status: 3 },
            { idx: 7, stepType: 15, status: 3 },
          ]);
          assert.deepEqual(
            yield* readAntigravityCompactionCheckpoint({
              state: fx.state,
              sessionId: sid,
              expectedUserInputs: 2,
            }),
            { kind: "ready", checkpointIdx: 5 },
          );

          // Terminal B1 error in (preSupersededIdx=3, lastUiIdx=5) -> b1_failed even when wake ends cleanly.
          fx.writeSteps(sid, [
            { idx: 0, stepType: 14, status: 3 },
            { idx: 3, stepType: 15, status: 3 },
            {
              idx: 4,
              stepType: 17,
              status: 3,
              payload: "RESOURCE_EXHAUSTED (code 429): Quota exhausted. reason:QUOTA_EXHAUSTED",
            },
            { idx: 5, stepType: 14, status: 3 },
            { idx: 6, stepType: 23, status: 3 },
            { idx: 7, stepType: 101, status: 3 },
            { idx: 8, stepType: 15, status: 3 },
          ]);
          const b1 = yield* readAntigravityCompactionCheckpoint({
            state: fx.state,
            sessionId: sid,
            expectedUserInputs: 2,
            preSupersededIdx: 3,
          });
          assert.strictEqual(b1.kind, "b1_failed");
          if (b1.kind === "b1_failed") {
            assert.strictEqual(b1.failure.class, "usage_limit");
            assert.strictEqual(b1.threadDisposition, "reusable");
          }

          // Recovered 17 -> 15 in (preSupersededIdx=3, lastUiIdx=6) -> ready with CHECKPOINT idx 7.
          fx.writeSteps(sid, [
            { idx: 0, stepType: 14, status: 3 },
            { idx: 3, stepType: 15, status: 3 },
            {
              idx: 4,
              stepType: 17,
              status: 3,
              payload: "RESOURCE_EXHAUSTED (code 429): Quota exhausted. reason:QUOTA_EXHAUSTED",
            },
            { idx: 5, stepType: 15, status: 3 },
            { idx: 6, stepType: 14, status: 3 },
            { idx: 7, stepType: 23, status: 3 },
            { idx: 8, stepType: 101, status: 3 },
          ]);
          assert.deepEqual(
            yield* readAntigravityCompactionCheckpoint({
              state: fx.state,
              sessionId: sid,
              expectedUserInputs: 2,
              preSupersededIdx: 3,
            }),
            { kind: "ready", checkpointIdx: 7 },
          );
        } finally {
          fx.cleanup();
        }
      }),
  );
});
