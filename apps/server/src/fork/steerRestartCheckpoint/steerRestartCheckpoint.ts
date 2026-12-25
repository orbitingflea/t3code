import { CommandId, type RunAttemptId, type RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";

import type * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";

type Outbox = Pick<EffectOutbox.EffectOutboxV2Shape, "listByCommandId" | "awaitSettled">;

/** A steer that restarts a run captures it again, so each attempt has its own effect. */
export function checkpointCaptureEffectId(attemptId: RunAttemptId): string {
  return `effect:checkpoint.capture:${attemptId}`;
}

/** Every capture of a run shares the run's command id, whichever attempt it belongs to. */
const listCaptures = (outbox: Pick<Outbox, "listByCommandId">, runId: RunId) =>
  outbox.listByCommandId(CommandId.make(`command:effect:checkpoint.capture:${runId}`));

const isUnsettled = (effect: Pick<EffectOutbox.OrchestrationEffectV2, "status">) =>
  effect.status === "pending" || effect.status === "running";

export const awaitsCheckpointCapture = (
  outbox: Pick<Outbox, "listByCommandId">,
  run: Pick<OrchestrationV2Run, "id" | "status" | "checkpointId">,
): Effect.Effect<boolean> =>
  run.status !== "completed" || run.checkpointId !== null
    ? Effect.succeed(false)
    : listCaptures(outbox, run.id).pipe(
        Effect.map((captures) => captures.some(isUnsettled)),
        Effect.orElseSucceed(() => false),
      );

/** Returns whether there was a capture to wait for. */
export const awaitCheckpointCapture = Effect.fnUntraced(function* (outbox: Outbox, runId: RunId) {
  const unsettled = (yield* listCaptures(outbox, runId)).filter(isUnsettled);
  yield* Effect.forEach(unsettled, ({ id }) => outbox.awaitSettled(id), { discard: true });
  return unsettled.length > 0;
});

export const awaitFailedCheckpointCapture = Effect.fnUntraced(function* (
  outbox: Outbox,
  runId: RunId,
) {
  yield* awaitCheckpointCapture(outbox, runId);
  return (yield* listCaptures(outbox, runId)).at(-1)?.status === "failed";
});
