import { describe, expect, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

import {
  EffectOutboxError,
  type OrchestrationEffectStatusV2,
  type OrchestrationEffectV2,
} from "../../orchestration-v2/EffectOutbox.ts";
import {
  awaitFailedCheckpointCapture,
  awaitsCheckpointCapture,
  awaitUnsettledCheckpointCapture,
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

describe("steerRestartCheckpoint", () => {
  it("checkpointCaptureEffectId keys the effect by attempt id", () => {
    expect(checkpointCaptureEffectId(attemptId2)).toBe("effect:checkpoint.capture:attempt-2");
  });

  it.effect(
    "awaitsCheckpointCapture skips outbox reads unless run completed without a checkpoint",
    () =>
      Effect.gen(function* () {
        let calls = 0;
        const outbox = {
          listByCommandId: () => {
            calls += 1;
            return Effect.succeed([
              makeCaptureEffect(checkpointCaptureEffectId(attemptId1), "pending"),
            ]);
          },
        };

        expect(
          yield* awaitsCheckpointCapture(outbox, {
            id: runId,
            status: "running",
            checkpointId: null,
          }),
        ).toBe(false);
        expect(
          yield* awaitsCheckpointCapture(outbox, {
            id: runId,
            status: "interrupted",
            checkpointId: null,
          }),
        ).toBe(false);
        expect(
          yield* awaitsCheckpointCapture(outbox, {
            id: runId,
            status: "completed",
            checkpointId: CheckpointId.make("cp-1"),
          }),
        ).toBe(false);
        expect(calls).toBe(0);
      }),
  );

  it.effect(
    "awaitsCheckpointCapture finds unsettled attempt-keyed and legacy run-keyed captures by command id",
    () =>
      Effect.gen(function* () {
        const seenCommandIds: Array<CommandId> = [];
        const attemptOutbox = {
          listByCommandId: (commandId: CommandId) => {
            seenCommandIds.push(commandId);
            return Effect.succeed([
              makeCaptureEffect(checkpointCaptureEffectId(attemptId1), "succeeded"),
              makeCaptureEffect(checkpointCaptureEffectId(attemptId2), "running"),
            ]);
          },
        };
        const legacyOutbox = {
          listByCommandId: (commandId: CommandId) => {
            seenCommandIds.push(commandId);
            return Effect.succeed([
              makeCaptureEffect(`effect:checkpoint.capture:${runId}`, "pending"),
            ]);
          },
        };
        const settledOutbox = {
          listByCommandId: () =>
            Effect.succeed([
              makeCaptureEffect(checkpointCaptureEffectId(attemptId1), "succeeded"),
              makeCaptureEffect(checkpointCaptureEffectId(attemptId2), "failed"),
              makeCaptureEffect(`effect:checkpoint.capture:${runId}`, "cancelled"),
            ]),
        };
        const completedRun = { id: runId, status: "completed" as const, checkpointId: null };

        expect(yield* awaitsCheckpointCapture(attemptOutbox, completedRun)).toBe(true);
        expect(yield* awaitsCheckpointCapture(legacyOutbox, completedRun)).toBe(true);
        expect(yield* awaitsCheckpointCapture(settledOutbox, completedRun)).toBe(false);
        expect(seenCommandIds).toEqual([expectedCommandId, expectedCommandId]);
      }),
  );

  it.effect("awaitsCheckpointCapture returns false when listByCommandId fails", () =>
    Effect.gen(function* () {
      const failingOutbox = {
        listByCommandId: () =>
          Effect.fail(new EffectOutboxError({ operation: "list", cause: new Error("boom") })),
      };

      expect(
        yield* awaitsCheckpointCapture(failingOutbox, {
          id: runId,
          status: "completed",
          checkpointId: null,
        }),
      ).toBe(false);
    }),
  );

  it.effect(
    "awaitUnsettledCheckpointCapture awaits the first unsettled capture id and skips settled or missing runs",
    () =>
      Effect.gen(function* () {
        const awaited: Array<string> = [];
        const outbox = {
          listByCommandId: () =>
            Effect.succeed([
              makeCaptureEffect(checkpointCaptureEffectId(attemptId1), "succeeded"),
              makeCaptureEffect(checkpointCaptureEffectId(attemptId2), "pending"),
            ]),
          awaitSettled: (effectId: string) => {
            awaited.push(effectId);
            return Effect.void;
          },
        };

        expect(yield* awaitUnsettledCheckpointCapture(outbox, undefined)).toBe(false);
        expect(
          yield* awaitUnsettledCheckpointCapture(outbox, {
            id: runId,
            status: "completed",
            checkpointId: CheckpointId.make("cp-1"),
          }),
        ).toBe(false);
        expect(awaited).toEqual([]);

        expect(
          yield* awaitUnsettledCheckpointCapture(outbox, {
            id: runId,
            status: "completed",
            checkpointId: null,
          }),
        ).toBe(true);
        expect(awaited).toEqual([checkpointCaptureEffectId(attemptId2)]);
      }),
  );

  it.effect(
    "awaitUnsettledCheckpointCapture awaits legacy run-keyed captures and surfaces awaitSettled failures",
    () =>
      Effect.gen(function* () {
        const awaited: Array<string> = [];
        const legacyId = `effect:checkpoint.capture:${runId}`;
        const legacyOutbox = {
          listByCommandId: () => Effect.succeed([makeCaptureEffect(legacyId, "running")]),
          awaitSettled: (effectId: string) => {
            awaited.push(effectId);
            return Effect.void;
          },
        };
        const completedRun = { id: runId, status: "completed" as const, checkpointId: null };

        expect(yield* awaitUnsettledCheckpointCapture(legacyOutbox, completedRun)).toBe(true);
        expect(awaited).toEqual([legacyId]);

        const error = new EffectOutboxError({
          operation: "awaitSettled",
          effectId: legacyId,
          cause: new Error("wait failed"),
        });
        const failingAwaitOutbox = {
          listByCommandId: () => Effect.succeed([makeCaptureEffect(legacyId, "pending")]),
          awaitSettled: () => Effect.fail(error),
        };
        const exit = yield* awaitUnsettledCheckpointCapture(failingAwaitOutbox, completedRun).pipe(
          Effect.exit,
        );
        expect(exit).toEqual(Exit.fail(error));
      }),
  );

  it.effect(
    "awaitFailedCheckpointCapture detects already-failed attempt-keyed captures and ignores succeeded ones",
    () =>
      Effect.gen(function* () {
        const failedId = checkpointCaptureEffectId(attemptId2);
        const effects = new Map<string, OrchestrationEffectV2>([
          [
            checkpointCaptureEffectId(attemptId1),
            makeCaptureEffect(checkpointCaptureEffectId(attemptId1), "succeeded"),
          ],
          [failedId, makeCaptureEffect(failedId, "failed")],
        ]);
        const awaited: Array<string> = [];
        const outbox = {
          get: (effectId: string) => Effect.succeed(Option.fromNullishOr(effects.get(effectId))),
          listByCommandId: () => Effect.succeed(Array.from(effects.values())),
          awaitSettled: (effectId: string) => {
            awaited.push(effectId);
            return Effect.void;
          },
        };
        const completedRun = { id: runId, status: "completed" as const, checkpointId: null };

        expect(yield* awaitFailedCheckpointCapture(outbox, completedRun)).toBe(true);
        expect(awaited).toEqual([failedId]);

        effects.set(failedId, makeCaptureEffect(failedId, "succeeded"));
        expect(yield* awaitFailedCheckpointCapture(outbox, completedRun)).toBe(false);
      }),
  );
});
