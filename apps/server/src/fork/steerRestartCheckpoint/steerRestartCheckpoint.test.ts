import { expect, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import type {
  OrchestrationEffectStatusV2,
  OrchestrationEffectV2,
} from "../../orchestration-v2/EffectOutbox.ts";
import {
  awaitCheckpointCapture,
  awaitFailedCheckpointCapture,
  awaitsCheckpointCapture,
  checkpointCaptureEffectId,
} from "./steerRestartCheckpoint.ts";

const runId = RunId.make("run-1");
const attemptId1 = RunAttemptId.make("attempt-1");
const attemptId2 = RunAttemptId.make("attempt-2");
const threadId = ThreadId.make("thread-1");
const scopeId = CheckpointScopeId.make("scope-1");
const expectedCommandId = CommandId.make(`command:effect:checkpoint.capture:${runId}`);

function makeCaptureEffect(id: string, status: OrchestrationEffectStatusV2): OrchestrationEffectV2 {
  return {
    id,
    commandId: expectedCommandId,
    threadId,
    request: { type: "checkpoint.capture", runId, scopeId },
    status,
    attemptCount: 1,
    availableAt: "2026-01-01T00:00:00.000Z",
    leaseOwner: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    completedAt: null,
    lastError: null,
  };
}

it.effect("a restarted run waits for its last attempt's capture and reports its failure", () =>
  Effect.gen(function* () {
    const first = checkpointCaptureEffectId(attemptId1);
    const last = checkpointCaptureEffectId(attemptId2);
    let lastStatus: OrchestrationEffectStatusV2 = "running";
    const awaited: Array<string> = [];
    const outbox = {
      get: () => Effect.succeedNone,
      listByCommandId: (commandId: CommandId) =>
        Effect.succeed(
          commandId === expectedCommandId
            ? [makeCaptureEffect(first, "succeeded"), makeCaptureEffect(last, lastStatus)]
            : [],
        ),
      awaitSettled: (effectId: string) =>
        Effect.sync(() => {
          awaited.push(effectId);
          lastStatus = "failed";
        }),
    };
    const run = { id: runId, status: "completed" as const, checkpointId: null };

    expect(yield* awaitsCheckpointCapture(outbox, run)).toBe(true);
    expect(yield* awaitCheckpointCapture(outbox, runId)).toBe(true);
    expect(awaited).toEqual([last]);
    expect(yield* awaitsCheckpointCapture(outbox, run)).toBe(false);
    expect(yield* awaitCheckpointCapture(outbox, runId)).toBe(false);
    expect(yield* awaitFailedCheckpointCapture(outbox, runId)).toBe(true);
  }),
);
