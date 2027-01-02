// oxlint-disable effecttsgo/node-builtin-import -- tests create temporary filesystem fixtures.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import * as Effect from "effect/Effect";

import {
  checkAntigravityInboxFailClosed,
  countAntigravityUserInputs,
  probeAntigravityForegroundIdleDisk,
  readAntigravityB1Outcome,
  readAntigravityCompactionCheckpoint,
  readAntigravityCompactionSummary,
  readAntigravityConversationSummary,
  readAntigravityReleasedOutcome,
} from "./diskProbe.ts";
import { makeAntigravityDiskFixture } from "./antigravityForegroundIdle.testkit.ts";
import {
  antigravityAwaitedToolOutlivesPrompt,
  antigravityToolDaemonOutlivesPrompt,
} from "./toolClassification.ts";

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
        const fx = makeAntigravityDiskFixture({ appFolder });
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
        const fx = makeAntigravityDiskFixture();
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

          // Non-atomic wake: inbox already consumed, summary lags at (IDLE, 4),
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
        const fx = makeAntigravityDiskFixture();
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
        const fx = makeAntigravityDiskFixture();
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
        const fx = makeAntigravityDiskFixture();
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
        const fx = makeAntigravityDiskFixture();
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

  it.effect(
    "readAntigravityCompactionSummary ignores earlier checkpoints from prior compactions",
    () =>
      Effect.gen(function* () {
        const fx = makeAntigravityDiskFixture();
        const varint = (value: number) => {
          const bytes: Array<number> = [];
          let remaining = value;
          do {
            bytes.push((remaining & 0x7f) | (remaining >= 0x80 ? 0x80 : 0));
            remaining >>>= 7;
          } while (remaining > 0);
          return Buffer.from(bytes);
        };
        const field = (num: number, body: Uint8Array) =>
          Buffer.concat([varint((num << 3) | 2), varint(body.length), body]);
        const checkpointPayload = (summary: string) =>
          field(30, field(5, Buffer.from(`<summary>${summary}</summary>`, "utf8")));

        try {
          const sid = "sess-compact-summary";
          // Earlier compaction at idx=2, followed by a newer user turn (idx=4) whose /compact has not reached disk yet.
          fx.writeSteps(sid, [
            { idx: 0, stepType: 14, status: 3 },
            { idx: 1, stepType: 15, status: 3 },
            { idx: 2, stepType: 23, status: 3, payload: checkpointPayload("Earlier summary.") },
            { idx: 3, stepType: 14, status: 3 },
            { idx: 4, stepType: 15, status: 3 },
            { idx: 5, stepType: 14, status: 3 },
          ]);
          assert.isUndefined(yield* readAntigravityCompactionSummary(fx.state, sid));
          assert.isUndefined(
            yield* readAntigravityCompactionSummary(fx.state, sid, { afterIdx: 4 }),
          );

          // Consecutive /compact before the second /compact's USER_INPUT hits disk: afterIdx rejects idx=2.
          fx.writeSteps(sid, [
            { idx: 0, stepType: 14, status: 3 },
            { idx: 2, stepType: 23, status: 3, payload: checkpointPayload("Earlier summary.") },
          ]);
          assert.isUndefined(
            yield* readAntigravityCompactionSummary(fx.state, sid, { afterIdx: 2 }),
          );

          // Once the current /compact checkpoint reaches disk after the turn start, its summary is returned.
          fx.writeSteps(sid, [
            { idx: 0, stepType: 14, status: 3 },
            { idx: 2, stepType: 23, status: 3, payload: checkpointPayload("Earlier summary.") },
            { idx: 3, stepType: 14, status: 3 },
            { idx: 4, stepType: 23, status: 3, payload: checkpointPayload("Current summary.") },
          ]);
          assert.strictEqual(
            yield* readAntigravityCompactionSummary(fx.state, sid, { afterIdx: 2 }),
            "Current summary.",
          );
          assert.strictEqual(
            yield* readAntigravityCompactionSummary(fx.state, sid),
            "Current summary.",
          );
        } finally {
          fx.cleanup();
        }
      }),
  );
});
