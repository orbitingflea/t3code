import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderTurnId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

export function notificationAcceptanceRunIds(
  parentRunId: RunId,
  messageRunId: RunId | null,
): readonly [RunId] | readonly [RunId, RunId] {
  return messageRunId !== null && messageRunId !== parentRunId
    ? [parentRunId, messageRunId]
    : [parentRunId];
}

export function isSteeredDeliveryTargetInterrupted(
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "userMessageId" | "status">>,
  message: Pick<OrchestrationV2ConversationMessage, "id" | "runId"> | undefined,
): boolean {
  if (message?.runId == null) return false;
  const targetRun = runs.find((run) => run.id === message.runId);
  return (
    targetRun !== undefined &&
    targetRun.userMessageId !== message.id &&
    targetRun.status === "interrupted"
  );
}

export interface SteerInterruptTarget {
  readonly threadId: ThreadId;
  readonly providerTurnId: ProviderTurnId;
}

export type SteerInterruptStage = "beforeDelivery" | "inFlight";

const STEER_INTERRUPT_CAUSE: Record<SteerInterruptStage, string> = {
  beforeDelivery: "The target run is being interrupted before the steering message was delivered.",
  inFlight: "The target run was interrupted while the steering message was in flight.",
};

export function makeSteerInterruptGuard<E>(
  projections: Pick<ProjectionStore.ProjectionStoreV2Shape, "hasRunInterruptRequest">,
  ErrorCtor: new (args: {
    readonly threadId: ThreadId;
    readonly operation: "steer";
    readonly providerTurnId: ProviderTurnId;
    readonly turnInterrupted: true;
    readonly cause: string;
  }) => E,
) {
  const failIfInterrupted = (
    target: SteerInterruptTarget,
    runId: RunId | undefined,
    stage: SteerInterruptStage,
  ): Effect.Effect<void, E | ProjectionStore.ProjectionStoreV2Error> =>
    runId === undefined
      ? Effect.void
      : projections.hasRunInterruptRequest(target.threadId, runId).pipe(
          Effect.flatMap((interrupted) =>
            interrupted
              ? Effect.fail(
                  new ErrorCtor({
                    threadId: target.threadId,
                    operation: "steer",
                    providerTurnId: target.providerTurnId,
                    turnInterrupted: true,
                    cause: STEER_INTERRUPT_CAUSE[stage],
                  }),
                )
              : Effect.void,
          ),
        );

  const isInterrupted = (
    threadId: ThreadId,
    status: string | undefined,
    runId: RunId | undefined,
  ): Effect.Effect<boolean, ProjectionStore.ProjectionStoreV2Error> => {
    if (status === "interrupted") return Effect.succeed(true);
    if (status === "completed" || runId === undefined) return Effect.succeed(false);
    return projections.hasRunInterruptRequest(threadId, runId);
  };

  return { failIfInterrupted, isInterrupted };
}
