import type {
  OrchestrationV2AppThread,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as SqlClient from "effect/sql/SqlClient";

import type * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import type * as EventSink from "../../orchestration-v2/EventSink.ts";
import {
  assertNotPrunedWorker,
  attachSqlClient,
  findFirstPrunedWorkerRecord,
  getAttachedSqlClient,
  getPrunedWorkerRecord,
  getPrunedWorkerRecordForService,
  isPrunedWorkerHistoryError,
  type OrchestratorWorkerHistoryPrunedError,
  PrunedWorkerHistoryError,
  toOrchestratorWorkerHistoryPrunedError,
} from "./sealedWorkerLedger.ts";

export {
  attachSqlClient,
  ensureSealedWorkerThreadsSchema,
  getAttachedSqlClient,
  getPrunedWorkerRecord,
  getPrunedWorkerRecordForService,
  hasPrunedWorkerLedgerTable,
  ignorePrunedWorkerHistoryError,
  isAtomicSealedThreadGuardError,
  isOrchestratorWorkerHistoryPrunedError,
  isPrunedWorkerReadOnly,
  OrchestratorWorkerHistoryPrunedError,
  prepareAtomicSealedThreadGuard,
  PrunedWorkerHistoryError,
  runtimeExcludePrunedBindingFragment,
  unwrapPrunedWorkerHistoryError,
} from "./sealedWorkerLedger.ts";
export {
  assertSealedWriteAllowed,
  isTerminalProviderSessionOnlyReconcile,
} from "./sealedWorkerWritePolicy.ts";

const SEALED_PROGRESS_TRIGGER_MARKER = "T3_PRUNED_WORKER_HISTORY";

function isSealedProgressTriggerError(value: unknown): boolean {
  const seen = new Set<unknown>();
  const stack: Array<unknown> = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === "string") {
      if (current.includes(SEALED_PROGRESS_TRIGGER_MARKER)) return true;
      continue;
    }
    if (!Predicate.isObject(current) || seen.has(current)) continue;
    seen.add(current);
    for (const key of ["message", "errstr", "cause", "reason"] as const) {
      if (key in current) {
        stack.push((current as Record<string, unknown>)[key]);
      }
    }
  }
  return false;
}

export const assertThreadNotSealed = <E>(
  service: object | undefined,
  threadId: ThreadId | string,
  mapError: (message: string) => E,
): Effect.Effect<void, E> =>
  getPrunedWorkerRecordForService(service, threadId).pipe(
    Effect.flatMap((sealed) =>
      sealed === null
        ? Effect.void
        : Effect.fail(mapError(toOrchestratorWorkerHistoryPrunedError(sealed).message)),
    ),
  );

export const assertMcpRemoteToolCallerNotSealed = <E>(
  toolName: string,
  callerThreadId: ThreadId | undefined,
  service: Effect.Effect<Option.Option<object>>,
  mapError: (message: string) => E,
): Effect.Effect<void, E> =>
  toolName === "t3_thread_send" && callerThreadId !== undefined
    ? service.pipe(
        Effect.flatMap((resolved) =>
          assertThreadNotSealed(Option.getOrUndefined(resolved), callerThreadId, mapError),
        ),
      )
    : Effect.void;

export function archivedLifecycleTargetThreadIds(
  command: OrchestrationV2ServerCommand,
): ReadonlyArray<ThreadId> {
  switch (command.type) {
    case "queued-message.promote-to-steer":
    case "queued-run.start":
    case "queue.resume":
    case "prepared-run.retry":
    case "thread.workspace.move":
    case "thread.guest-share.open":
    case "thread.guest-share.redeem":
    case "thread.guest-message.submit":
    case "thread.guest-message.dismiss":
      return [command.threadId];
    case "message.dispatch":
      return command.manualContinuationOfRunId !== undefined || command.guestMessageId !== undefined
        ? [command.threadId]
        : [];
    case "thread.merge_back":
      return [command.targetThreadId];
    case "thread.pull-request.watch":
      return command.watching ? [command.threadId] : [];
    case "thread.pull-request-watch.sync":
      return command.wake !== undefined ? [command.threadId] : [];
    case "thread.metadata.update":
      return command.limitRecovery != null ? [command.threadId] : [];
    default:
      return [];
  }
}

export function commandTargetThreadIds(
  command: OrchestrationV2ServerCommand,
  cascadeIds: ReadonlyArray<ThreadId> = [],
): ReadonlyArray<ThreadId> {
  switch (command.type) {
    case "thread.fork":
    case "thread.merge_back":
      return [command.targetThreadId, command.sourceThreadId];
    case "thread.created.record":
      return [command.parentThreadId, command.targetThreadId];
    case "delegated_task.request":
    case "delegated_task.remote.request":
    case "delegated_task.remote.start":
    case "delegated_task.remote.questions":
    case "delegated_task.remote.complete":
    case "delegated_task.remote.stop":
    case "delegated_task.wake-policy":
    case "delegated_task.completion-delivery.acknowledge":
    case "delegated_task.completion-delivery.dispose":
      return [command.parentThreadId];
    case "thread.delete":
    case "thread.archive":
    case "thread.unarchive":
      return [command.threadId, ...cascadeIds];
    default:
      return [command.threadId];
  }
}

export function isAllowedOnSealedThread(
  command: OrchestrationV2ServerCommand,
  storedThread: Pick<OrchestrationV2AppThread, "providerInstanceId"> | null,
): boolean {
  switch (command.type) {
    case "thread.archive":
    case "thread.unarchive":
    case "thread.delete":
    case "thread.guest-share.close":
    case "thread.settle":
    case "thread.auto-settle":
    case "thread.unsettle":
    case "thread.snooze":
    case "thread.unsnooze":
    case "thread.auto-settle.set":
    case "thread.pin":
    case "thread.unpin":
    case "thread.pin.reorder":
    case "thread.active.reorder":
    case "thread.group.set":
    case "thread.tag.set":
    case "thread.tool-overrides.set":
    case "thread.visit":
    case "thread.mark-unread":
    case "thread.pull-request.link":
    case "thread.pull-request.unlink":
    case "thread.pull-request-link.sync":
    case "thread.pull-request.sync":
    case "thread.pull-request.merge-settlement":
    case "thread.issue.link":
    case "thread.issue.unlink":
    case "thread.runtime-mode.set":
    case "thread.interaction-mode.set":
    case "provider-session.detach":
    case "delegated_task.completion-delivery.dispose":
      return true;

    case "thread.pull-request.watch":
      return command.watching === false;

    case "thread.pull-request-watch.sync":
      return (
        command.wake === undefined &&
        command.watch === null &&
        !(command.others?.some((entry) => entry.watch !== null) ?? false)
      );

    case "thread.metadata.update":
      if (command.continuation !== undefined) return false;
      if (command.regenerateTitle === true) return false;
      if (
        command.limitRecovery != null &&
        (command.limitRecovery.autoResume === true || command.limitRecovery.snooze === true)
      ) {
        return false;
      }
      return true;

    case "thread.model-selection.set":
      return (
        storedThread !== null &&
        storedThread.providerInstanceId === command.modelSelection.instanceId
      );

    case "thread.stop":
    case "thread.create":
    case "thread.guest-share.open":
    case "thread.guest-share.redeem":
    case "thread.guest-message.submit":
    case "thread.guest-message.dismiss":
    case "thread.title.regeneration.complete":
    case "thread.workspace.move":
    case "thread.project.adopt-folder":
    case "thread.pull-request-watch.checks-reopen":
    case "thread.link-origin.adopt":
    case "thread.handoff.update":
    case "message.dispatch":
    case "notification.delivery.accept":
    case "prepared-run.release":
    case "prepared-run.progress":
    case "prepared-run.fail":
    case "prepared-run.retry":
    case "subagent.stop":
    case "run.interrupt":
    case "run.output.submit":
    case "queued-message.promote-to-steer":
    case "queue.resume":
    case "queued-run.start":
    case "queued-run.reorder":
    case "queued-run.cancel":
    case "queued-run.edit":
    case "runtime-request.respond":
    case "runtime-request.delivery.fail":
    case "thread.user-input.dismiss":
    case "checkpoint.rollback":
    case "checkpoint.rollback.fail":
    case "thread.fork":
    case "thread.merge_back":
    case "delegated_task.request":
    case "delegated_task.remote.request":
    case "delegated_task.remote.start":
    case "delegated_task.remote.questions":
    case "delegated_task.remote.complete":
    case "delegated_task.remote.stop":
    case "delegated_task.wake-policy":
    case "delegated_task.completion-delivery.acknowledge":
    case "thread.created.record":
    case "provider.switch":
    case "thread.interrupt.unresponsive":
    case "thread.background-work.settle":
    case "secret_request.record":
    case "secret_delivery.record":
    case "feedback_request.record":
    case "handoff_request.record":
    case "link_request.record":
    case "captain_question.record":
    case "captain_status.record":
    case "thread.captain-claim.set":
    case "thread.captain.assign":
    case "thread.captain.set":
    case "thread.delegated-from.release":
    case "thread.linked-thread.set":
    case "thread.voice-transcript.apply":
    case "thread.voice-transcript.retry":
      return false;

    default: {
      const exhaustive: never = command;
      return exhaustive;
    }
  }
}

const hasEarlierLifecycleBlock = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  targetThreadIds: ReadonlyArray<ThreadId>,
  archivedLifecycleThreadIds: ReadonlyArray<ThreadId>,
) {
  const uniqueTargets = [...new Set(targetThreadIds)];
  if (uniqueTargets.length > 0) {
    const deleted = yield* sql`
      SELECT 1
      FROM orchestration_v2_projection_threads
      WHERE thread_id IN ${sql.in(uniqueTargets)}
        AND deleted_at IS NOT NULL
      LIMIT 1
    `;
    if (deleted.length > 0) return true;
  }
  const uniqueArchived = [...new Set(archivedLifecycleThreadIds)];
  if (uniqueArchived.length > 0) {
    const archived = yield* sql`
      SELECT 1
      FROM orchestration_v2_projection_threads
      WHERE thread_id IN ${sql.in(uniqueArchived)}
        AND archived_at IS NOT NULL
      LIMIT 1
    `;
    if (archived.length > 0) return true;
  }
  return false;
});

/** Unconditional command-level gate run inside EventSink.commitCommand's BEGIN IMMEDIATE transaction. */
export const assertSealedCommandGate = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  targetThreadIds: ReadonlyArray<ThreadId>,
  allowedOnSealed: boolean | undefined,
  commandType?: string,
) {
  if (allowedOnSealed ?? commandType === "thread.delete") return;
  const sealed = yield* findFirstPrunedWorkerRecord(sql, targetThreadIds);
  if (sealed !== null) {
    return yield* new PrunedWorkerHistoryError(sealed);
  }
});

/** Transactional gate wrapping Orchestrator's zero-event noop receipt write inside BEGIN IMMEDIATE. */
export const withSealedNoopCommandGate =
  (
    sql: SqlClient.SqlClient | undefined,
    targetThreadIds: ReadonlyArray<ThreadId>,
    allowedOnSealed: boolean,
  ) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    sql === undefined
      ? effect
      : sql.withTransaction(
          assertSealedCommandGate(sql, targetThreadIds, allowedOnSealed).pipe(
            Effect.andThen(effect),
          ),
        );

/** Unwraps PrunedWorkerHistoryError preserved on EventSinkWriteError.cause and attaches sql to the sink. */
export function wrapEventSinkWithSealedErrors(
  service: EventSink.EventSinkV2Shape,
  sql: SqlClient.SqlClient,
): EventSink.EventSinkV2Shape {
  const unwrap = <A, R>(
    effect: Effect.Effect<A, EventSink.EventSinkV2Error, R>,
    events?: ReadonlyArray<{ readonly threadId: ThreadId }>,
  ): Effect.Effect<A, EventSink.EventSinkV2Error, R> =>
    effect.pipe(
      Effect.catch((error) => {
        if (error._tag === "EventSinkWriteError" && isPrunedWorkerHistoryError(error.cause)) {
          return Effect.fail(error.cause);
        }
        if (
          error._tag === "EventSinkWriteError" &&
          events !== undefined &&
          events.length > 0 &&
          isSealedProgressTriggerError(error.cause)
        ) {
          return findFirstPrunedWorkerRecord(
            sql,
            events.map((event) => event.threadId),
          ).pipe(
            Effect.orElseSucceed(() => null),
            Effect.flatMap((sealed) =>
              Effect.fail(sealed !== null ? new PrunedWorkerHistoryError(sealed) : error),
            ),
          );
        }
        return Effect.fail(error);
      }),
    );
  const wrapped: EventSink.EventSinkV2Shape = {
    ...service,
    write: (input) => unwrap(service.write(input), input.events),
    writeWithEffects: (input) => unwrap(service.writeWithEffects(input), input.events),
    writeIfRunCurrent: (input) => unwrap(service.writeIfRunCurrent(input)),
    writeIfProviderThreadOwner: (input) => unwrap(service.writeIfProviderThreadOwner(input)),
    writeIfProviderThreadUnchanged: (input) =>
      unwrap(service.writeIfProviderThreadUnchanged(input)),
    writeIfTurnItemUnchanged: (input) => unwrap(service.writeIfTurnItemUnchanged(input)),
    writeIfSubagentUnchanged: (input) => unwrap(service.writeIfSubagentUnchanged(input)),
    commitCommand: (input) => unwrap(service.commitCommand(input)),
    commitRejectedCommand: (input) => unwrap(service.commitRejectedCommand(input)),
  };
  return attachSqlClient(wrapped, sql);
}

/** Transactional gate inside EventSink.commitRejectedCommand (preserving deleted/archived ahead of Sealed). */
export const assertSealedRejectedCommandGate = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  targetThreadIds: ReadonlyArray<ThreadId>,
  allowedOnSealed: boolean,
  archivedLifecycleThreadIds: ReadonlyArray<ThreadId> = [],
) {
  if (allowedOnSealed) return;
  const sealed = yield* findFirstPrunedWorkerRecord(sql, targetThreadIds);
  if (sealed === null) return;
  if (yield* hasEarlierLifecycleBlock(sql, targetThreadIds, archivedLifecycleThreadIds)) return;
  return yield* new PrunedWorkerHistoryError(sealed);
});

const readStoredProviderInstanceId = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  sql<{ readonly provider_instance_id: string | null }>`
    SELECT
      CASE WHEN json_valid(payload_json)
        THEN COALESCE(json_extract(payload_json, '$.providerInstanceId'), default_provider)
        ELSE default_provider END AS provider_instance_id
    FROM orchestration_v2_projection_threads
    WHERE thread_id = ${threadId}
    LIMIT 1
  `.pipe(
    Effect.map((rows) => {
      const id = rows[0]?.provider_instance_id;
      return id == null
        ? null
        : ({ providerInstanceId: id as ProviderInstanceId } satisfies Pick<
            OrchestrationV2AppThread,
            "providerInstanceId"
          >);
    }),
  );

export const resolveAllowedOnSealedForCommand = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  command: OrchestrationV2ServerCommand,
) {
  if (command.type !== "thread.model-selection.set") {
    return isAllowedOnSealedThread(command, null);
  }
  const stored = yield* readStoredProviderInstanceId(sql, command.threadId);
  return isAllowedOnSealedThread(command, stored);
});

/**
 * Single read-only snapshot lookup for Orchestrator's receipt replay fast path:
 * reads the receipt and seal state together so pre-seal accepted receipts on a
 * Sealed thread always throw OrchestratorWorkerHistoryPrunedError.
 */
export const readReceiptWithSealedGuard = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  commandReceipts: CommandReceiptStore.CommandReceiptStoreV2["Service"],
  command: OrchestrationV2ServerCommand,
  cascadeIds: ReadonlyArray<ThreadId> = [],
) {
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const existingReceipt = yield* commandReceipts.getByCommandId(command.commandId);
        if (Option.isNone(existingReceipt)) {
          return existingReceipt;
        }
        const targetThreadIds = commandTargetThreadIds(command, cascadeIds);
        const sealed = yield* findFirstPrunedWorkerRecord(sql, targetThreadIds);
        if (sealed === null) {
          return existingReceipt;
        }
        const allowed = yield* resolveAllowedOnSealedForCommand(sql, command);
        if (allowed) {
          return existingReceipt;
        }
        if (existingReceipt.value.status === "accepted") {
          return yield* toOrchestratorWorkerHistoryPrunedError(sealed);
        }
        // Keep deleted/archived earlier-lifecycle rejections ahead of Sealed on replay.
        if (
          !(yield* hasEarlierLifecycleBlock(
            sql,
            targetThreadIds,
            archivedLifecycleTargetThreadIds(command),
          ))
        ) {
          return yield* toOrchestratorWorkerHistoryPrunedError(sealed);
        }
        return existingReceipt;
      }),
    )
    .pipe(NodeSqliteClient.readOnly);
});

const assertLiveUnarchivedNotSealed = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
): Effect.fn.Return<void, OrchestratorWorkerHistoryPrunedError> {
  const sealed = yield* Effect.gen(function* () {
    const rows = yield* sql<{
      readonly deleted_at: string | null;
      readonly archived_at: string | null;
    }>`
      SELECT deleted_at, archived_at
      FROM orchestration_v2_projection_threads
      WHERE thread_id = ${threadId}
      LIMIT 1
    `;
    const row = rows[0];
    if (row === undefined || row.deleted_at !== null || row.archived_at !== null) {
      return null;
    }
    return yield* getPrunedWorkerRecord(sql, threadId);
  }).pipe(
    NodeSqliteClient.readOnly,
    Effect.orElseSucceed(() => null),
  );
  if (sealed !== null) {
    return yield* toOrchestratorWorkerHistoryPrunedError(sealed);
  }
});

/** Pre-check in ThreadMessageIntake before validating or claiming attachments (deleted/archived stay ahead). */
export const checkSealedBeforeAttachments = Effect.fnUntraced(function* (
  threadId: ThreadId,
  idleOnly?: boolean,
  service?: object,
): Effect.fn.Return<void, OrchestratorWorkerHistoryPrunedError> {
  if (idleOnly === true) return;
  const attachedSql = getAttachedSqlClient(service);
  const sql =
    attachedSql ?? Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
  if (sql === undefined) return;
  yield* assertLiveUnarchivedNotSealed(sql, threadId);
});

export const assertDispatchTargetNotSealed = (
  sql: SqlClient.SqlClient | undefined,
  command: OrchestrationV2ServerCommand,
): Effect.Effect<void, OrchestratorWorkerHistoryPrunedError> => {
  if (sql === undefined) return Effect.void;
  const targetThreadId = (() => {
    switch (command.type) {
      case "thread.metadata.update":
        return command.continuation === undefined ? null : command.threadId;
      case "message.dispatch":
        return command.idleOnly === true ? null : command.threadId;
      case "delegated_task.request":
        return command.parentThreadId;
      case "prepared-run.release":
      case "prepared-run.retry":
        return command.threadId;
      default:
        return null;
    }
  })();
  return targetThreadId === null ? Effect.void : assertLiveUnarchivedNotSealed(sql, targetThreadId);
};

export const assertSendTargetNotSealed = (
  sql: SqlClient.SqlClient | undefined,
  threadId: ThreadId,
): Effect.Effect<void, OrchestratorWorkerHistoryPrunedError> =>
  sql === undefined ? Effect.void : assertNotPrunedWorker(sql, threadId);
