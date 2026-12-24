import { CommandId, type RunAttemptId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";

type CheckpointCaptureRun = Pick<OrchestrationV2Run, "id" | "status" | "checkpointId">;

export function checkpointCaptureEffectId(attemptId: RunAttemptId): string {
  return `effect:checkpoint.capture:${attemptId}`;
}

function unsettledCheckpointCapture(
  effectOutbox: Pick<EffectOutbox.EffectOutboxV2Shape, "listByCommandId"> &
    Partial<Pick<EffectOutbox.EffectOutboxV2Shape, "get">>,
  run: CheckpointCaptureRun,
): Effect.Effect<Option.Option<string>> {
  if (run.status !== "completed" || run.checkpointId !== null) {
    return Effect.succeed(Option.none<string>());
  }
  const runScopedId = `effect:checkpoint.capture:${run.id}`;
  const isUnsettled = (effect: { readonly status: string }) =>
    effect.status === "pending" || effect.status === "running";
  const directLookup =
    effectOutbox.get !== undefined
      ? effectOutbox.get(runScopedId).pipe(Effect.orElseSucceed(() => Option.none()))
      : Effect.succeedNone;
  const byCommand = effectOutbox
    .listByCommandId(CommandId.make(`command:effect:checkpoint.capture:${run.id}`))
    .pipe(Effect.orElseSucceed((): ReadonlyArray<EffectOutbox.OrchestrationEffectV2> => []));
  return Effect.all([directLookup, byCommand], { concurrency: "unbounded" }).pipe(
    Effect.map(([direct, effects]) =>
      Option.exists(direct, isUnsettled)
        ? Option.some(runScopedId)
        : Option.fromNullishOr(effects.find(isUnsettled)?.id),
    ),
  );
}

export function awaitsCheckpointCapture(
  effectOutbox: Pick<EffectOutbox.EffectOutboxV2Shape, "listByCommandId"> &
    Partial<Pick<EffectOutbox.EffectOutboxV2Shape, "get">>,
  run: CheckpointCaptureRun,
): Effect.Effect<boolean> {
  return Effect.map(unsettledCheckpointCapture(effectOutbox, run), Option.isSome);
}

export function awaitUnsettledCheckpointCapture(
  effectOutbox: Pick<EffectOutbox.EffectOutboxV2Shape, "listByCommandId" | "awaitSettled"> &
    Partial<Pick<EffectOutbox.EffectOutboxV2Shape, "get">>,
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

export function awaitFailedCheckpointCapture(
  effectOutbox: Pick<EffectOutbox.EffectOutboxV2Shape, "get" | "listByCommandId" | "awaitSettled">,
  run: CheckpointCaptureRun,
): Effect.Effect<boolean, EffectOutbox.EffectOutboxError> {
  const runScopedId = `effect:checkpoint.capture:${run.id}`;
  return Effect.gen(function* () {
    const direct = yield* effectOutbox.get(runScopedId);
    const captureId = Option.isSome(direct)
      ? runScopedId
      : yield* effectOutbox
          .listByCommandId(CommandId.make(`command:effect:checkpoint.capture:${run.id}`))
          .pipe(
            Effect.map(
              (effects) =>
                effects.find((effect) => effect.status === "pending" || effect.status === "running")
                  ?.id ?? effects.at(-1)?.id,
            ),
          );
    if (captureId === undefined) return false;
    yield* effectOutbox.awaitSettled(captureId);
    const settled = yield* effectOutbox.get(captureId);
    return Option.exists(settled, (effect) => effect.status === "failed");
  });
}
