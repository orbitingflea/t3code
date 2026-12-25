import { CommandId, type RunAttemptId, type RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";

type Reader = Pick<EffectOutbox.EffectOutboxV2Shape, "get" | "listByCommandId">;
type Outbox = Reader & Pick<EffectOutbox.EffectOutboxV2Shape, "awaitSettled">;

/** A steer that restarts a run captures it again, so each attempt has its own effect. */
export function checkpointCaptureEffectId(attemptId: RunAttemptId): string {
  return `effect:checkpoint.capture:${attemptId}`;
}

/** Upstream keys a capture by run. An attempt's own capture shares only the run's command id. */
const listCaptures = (outbox: Reader, runId: RunId) =>
  Effect.all(
    [
      outbox.get(`effect:checkpoint.capture:${runId}`),
      outbox.listByCommandId(CommandId.make(`command:effect:checkpoint.capture:${runId}`)),
    ],
    { concurrency: "unbounded" },
  ).pipe(Effect.map(([keyedByRun, captures]) => [...Option.toArray(keyedByRun), ...captures]));

const isUnsettled = (effect: Pick<EffectOutbox.OrchestrationEffectV2, "status">) =>
  effect.status === "pending" || effect.status === "running";

export const awaitsCheckpointCapture = (
  outbox: Reader,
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
