import { CommandId, type OrchestrationV2Run, type RunAttemptId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";

type CheckpointCaptureRun = Pick<OrchestrationV2Run, "id" | "status" | "checkpointId">;

export function checkpointCaptureEffectId(attemptId: RunAttemptId): string {
  return `effect:checkpoint.capture:${attemptId}`;
}

function unsettledCheckpointCapture(
  effectOutbox: Pick<EffectOutbox.EffectOutboxV2Shape, "listByCommandId">,
  run: CheckpointCaptureRun,
): Effect.Effect<Option.Option<string>> {
  return run.status !== "completed" || run.checkpointId !== null
    ? Effect.succeed(Option.none<string>())
    : effectOutbox
        .listByCommandId(CommandId.make(`command:effect:checkpoint.capture:${run.id}`))
        .pipe(
          Effect.map((effects) =>
            Option.fromNullishOr(
              effects.find((effect) => effect.status === "pending" || effect.status === "running")
                ?.id,
            ),
          ),
          Effect.orElseSucceed(() => Option.none<string>()),
        );
}

export function awaitsCheckpointCapture(
  effectOutbox: Pick<EffectOutbox.EffectOutboxV2Shape, "listByCommandId">,
  run: CheckpointCaptureRun,
): Effect.Effect<boolean> {
  return Effect.map(unsettledCheckpointCapture(effectOutbox, run), Option.isSome);
}

export function awaitUnsettledCheckpointCapture(
  effectOutbox: Pick<EffectOutbox.EffectOutboxV2Shape, "listByCommandId" | "awaitSettled">,
  run: CheckpointCaptureRun | undefined,
): Effect.Effect<boolean, EffectOutbox.EffectOutboxError> {
  if (run === undefined) return Effect.succeed(false);
  return unsettledCheckpointCapture(effectOutbox, run).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(false),
        onSome: (effectId) => effectOutbox.awaitSettled(effectId).pipe(Effect.as(true)),
      }),
    ),
  );
}
