import type { OrchestrationV2SecretDeliveryRecordCommand } from "@t3tools/contracts/fork/secretDelivery";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { isActiveRun } from "../../orchestration-v2/CommandPolicy.ts";

interface DispatchSecretDeliveryInput<EEmit, EProj, EDispatch> {
  readonly command: OrchestrationV2SecretDeliveryRecordCommand;
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly nextTurnItemOrdinal: (
    projection: Pick<OrchestrationV2ThreadProjection, "thread"> &
      Partial<Pick<OrchestrationV2ThreadProjection, "turnItems">>,
  ) => Effect.Effect<number, EProj>;
  readonly providerTurnForRun: (
    projection: {
      readonly runs: ReadonlyArray<OrchestrationV2Run>;
      readonly nodes: ReadonlyArray<OrchestrationV2ExecutionNode>;
      readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
      readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
    },
    run: OrchestrationV2Run,
  ) => OrchestrationV2ProviderTurn | undefined;
  readonly emit: (
    event: Omit<Extract<OrchestrationV2DomainEvent, { readonly type: "turn-item.updated" }>, "id">,
  ) => Effect.Effect<unknown, EEmit>;
  readonly onProjectionError: (cause: unknown) => EProj;
  readonly onDispatchError: (cause: string) => EDispatch;
}

export const dispatchSecretDeliveryRecord = Effect.fn(
  "SecretDelivery.dispatchSecretDeliveryRecord",
)(function* <EEmit, EProj, EDispatch>(input: DispatchSecretDeliveryInput<EEmit, EProj, EDispatch>) {
  const { command } = input;
  const projection = yield* input.projectionStore
    .getRunCardRecords(command.threadId, command.runId, command.nodeId, "secret_delivery")
    .pipe(Effect.mapError(input.onProjectionError));
  if (projection.thread.deletedAt !== null || projection.thread.archivedAt !== null) {
    return yield* Effect.fail(
      input.onDispatchError(`Thread ${command.threadId} is no longer active.`),
    );
  }
  const run = projection.runs.find((candidate) => candidate.id === command.runId);
  if (run === undefined) {
    return yield* Effect.fail(input.onDispatchError(`Run ${command.runId} was not found.`));
  }
  const stopped = yield* input.projectionStore
    .hasRunInterruptRequest(command.threadId, run.id)
    .pipe(Effect.mapError(input.onProjectionError));
  if (!isActiveRun(run) || stopped) {
    return yield* Effect.fail(
      input.onDispatchError(
        stopped
          ? `Run ${command.runId} was stopped.`
          : `Run ${command.runId} is no longer active (${run.status}).`,
      ),
    );
  }
  const existing = projection.turnItems.find((item) => item.id === command.turnItemId);
  if (existing === undefined && run.rootNodeId !== command.nodeId) {
    return yield* Effect.fail(
      input.onDispatchError(`Node ${command.nodeId} is not the root of run ${command.runId}.`),
    );
  }
  if (existing !== undefined && existing.type !== "secret_delivery") {
    return yield* Effect.fail(
      input.onDispatchError(`Turn item ${command.turnItemId} is not a secret delivery.`),
    );
  }
  if (existing !== undefined && existing.runId !== command.runId) {
    return yield* Effect.fail(
      input.onDispatchError(`Secret delivery ${command.turnItemId} belongs to another run.`),
    );
  }
  const now = yield* DateTime.now;
  const turnItem: OrchestrationV2TurnItem =
    existing ??
    ({
      id: command.turnItemId,
      threadId: command.threadId,
      runId: command.runId,
      nodeId: command.nodeId,
      providerThreadId: run.providerThreadId,
      providerTurnId: input.providerTurnForRun(projection, run)?.id ?? null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: yield* input.nextTurnItemOrdinal(projection),
      status: "completed",
      title: command.label,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "secret_delivery",
      label: command.label,
      reason: command.reason,
      ...(command.url === undefined ? {} : { url: command.url }),
      ...(command.fields === undefined ? {} : { fields: command.fields }),
      expiresAt: command.expiresAt,
    } satisfies OrchestrationV2TurnItem);
  yield* input.emit({
    type: "turn-item.updated",
    threadId: command.threadId,
    runId: command.runId,
    nodeId: turnItem.nodeId ?? command.nodeId,
    providerInstanceId: run.providerInstanceId,
    occurredAt: now,
    payload: turnItem,
  });
});
