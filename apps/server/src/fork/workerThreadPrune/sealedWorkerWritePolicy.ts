import {
  OrchestrationV2AppThreadJson,
  type OrchestrationV2DomainEvent,
  OrchestrationV2RunJson,
  OrchestrationV2SubagentJson,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import {
  getPrunedWorkerRecord,
  getPrunedWorkerRecords,
  hasPrunedWorkerLedgerTable,
  PrunedWorkerHistoryError,
  type PrunedWorkerRecord,
} from "./sealedWorkerLedger.ts";

const encodeAppThreadJson = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadJson),
);
const encodeRunJson = Schema.encodeEffect(Schema.fromJsonString(OrchestrationV2RunJson));
const encodeSubagentJson = Schema.encodeEffect(Schema.fromJsonString(OrchestrationV2SubagentJson));

function jsonDeepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    for (let i = 0; i < left.length; i += 1) {
      if (!jsonDeepEqual(left[i], right[i])) return false;
    }
    return true;
  }
  if (typeof left === "object" && typeof right === "object") {
    const leftRecord = left as Record<string, unknown>;
    const rightRecord = right as Record<string, unknown>;
    const leftKeys = Object.keys(leftRecord).filter((key) => leftRecord[key] !== undefined);
    const rightKeys = Object.keys(rightRecord).filter((key) => rightRecord[key] !== undefined);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) {
      if (!Object.prototype.hasOwnProperty.call(rightRecord, key)) return false;
      if (!jsonDeepEqual(leftRecord[key], rightRecord[key])) return false;
    }
    return true;
  }
  return false;
}

function parseJsonRecord(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Predicate.isObject(parsed) && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isTerminalProviderSessionEvent(event: OrchestrationV2DomainEvent): boolean {
  return (
    event.type === "provider-session.updated" &&
    (event.payload.status === "stopped" || event.payload.status === "error") &&
    (event.payload.extensionStatuses === undefined || event.payload.extensionStatuses.length === 0)
  );
}

export function isTerminalProviderSessionOnlyReconcile(
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
): boolean {
  return events.length > 0 && events.every((event) => isTerminalProviderSessionEvent(event));
}

function isCleanupEffectAllowedOnSealed(
  effect: EffectOutbox.PendingOrchestrationEffectV2,
): boolean {
  switch (effect.request.type) {
    case "attachment.cleanup":
    case "thread-content.purge":
    case "provider-session.detach":
    case "provider-session.apply-thread-title":
    case "scheduled-tasks.cleanup":
    case "terminal.cleanup":
    case "preview.cleanup":
      return true;
    case "provider-runtime.continue":
    case "provider-session.apply-model-selection":
    case "provider-turn.start":
    case "provider-turn.interrupt":
    case "provider-turn.steer":
    case "provider-turn.restart":
    case "runtime-request.respond":
    case "provider-thread.rollback":
    case "checkpoint.capture":
    case "thread-title.generate":
    case "delegated-tasks.stop":
      return false;
    default: {
      const exhaustive: never = effect.request;
      return exhaustive;
    }
  }
}

function isArmedLimitRecoveryJson(value: unknown): boolean {
  return Predicate.isObject(value) && (value.autoResume === true || value.snooze === true);
}

const checkThreadCreatedAncestry = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  event: Extract<OrchestrationV2DomainEvent, { readonly type: "thread.created" }>,
) {
  const selfSealed = yield* getPrunedWorkerRecord(sql, event.threadId);
  if (selfSealed !== null) {
    return yield* new PrunedWorkerHistoryError(selfSealed);
  }
  const queue: Array<string> = [];
  if (event.payload.lineage.parentThreadId !== null) {
    queue.push(event.payload.lineage.parentThreadId);
  }
  if (event.payload.forkedFrom?.type === "run") {
    queue.push(event.payload.forkedFrom.threadId);
  }
  const visited = new Set<string>();
  while (queue.length > 0) {
    const ancestorId = queue.shift()!;
    if (visited.has(ancestorId)) continue;
    visited.add(ancestorId);
    const sealed = yield* getPrunedWorkerRecord(sql, ancestorId);
    if (sealed !== null) {
      return yield* new PrunedWorkerHistoryError(sealed);
    }
    const rows = yield* sql<{
      readonly parent_id: string | null;
      readonly fork_source_id: string | null;
    }>`
      SELECT
        CASE WHEN json_valid(payload_json)
          THEN json_extract(payload_json, '$.lineage.parentThreadId')
          ELSE NULL END AS parent_id,
        CASE WHEN json_valid(payload_json) AND json_extract(payload_json, '$.forkedFrom.type') = 'run'
          THEN json_extract(payload_json, '$.forkedFrom.threadId')
          ELSE NULL END AS fork_source_id
      FROM orchestration_v2_projection_threads
      WHERE thread_id = ${ancestorId}
      LIMIT 1
    `;
    const row = rows[0];
    if (row === undefined) continue;
    if (row.parent_id !== null && !visited.has(row.parent_id)) {
      queue.push(row.parent_id);
    }
    if (row.fork_source_id !== null && !visited.has(row.fork_source_id)) {
      queue.push(row.fork_source_id);
    }
  }
});

const loadStagedTransition = Effect.fnUntraced(function* <E1, E2>(
  staged: Map<string, Record<string, unknown>>,
  key: string,
  sealed: PrunedWorkerRecord,
  loadRow: Effect.Effect<ReadonlyArray<{ readonly payload_json: string }>, E1>,
  encodeNext: Effect.Effect<string, E2>,
) {
  let existing = staged.get(key);
  if (existing === undefined) {
    const rows = yield* loadRow;
    const parsed = rows[0] === undefined ? null : parseJsonRecord(rows[0].payload_json);
    if (parsed === null) {
      return yield* new PrunedWorkerHistoryError(sealed);
    }
    existing = parsed;
  }
  const next = parseJsonRecord(yield* encodeNext);
  if (next === null) {
    return yield* new PrunedWorkerHistoryError(sealed);
  }
  return { existing, next };
});

/**
 * Exhaustive structural backstop run inside EventSink.commitCommand and all EventSink.write*
 * transactions before appending events or enqueueing effects.
 */
export const assertSealedWriteAllowed = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
  effects: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2> = [],
) {
  if (events.length === 0 && effects.length === 0) return;
  if (!(yield* hasPrunedWorkerLedgerTable(sql))) return;

  for (const event of events) {
    if (event.type === "thread.created") {
      yield* checkThreadCreatedAncestry(sql, event);
    }
  }

  const candidateThreadIds = new Set<string>();
  for (const event of events) {
    candidateThreadIds.add(event.threadId);
    if (event.type === "provider-thread.updated" && event.payload.appThreadId !== null) {
      candidateThreadIds.add(event.payload.appThreadId);
    }
  }
  for (const effect of effects) {
    candidateThreadIds.add(effect.threadId);
  }

  const sealedMap = yield* getPrunedWorkerRecords(sql, candidateThreadIds);
  if (sealedMap.size === 0) return;

  for (const effect of effects) {
    const sealed = sealedMap.get(effect.threadId);
    if (sealed !== undefined && !isCleanupEffectAllowedOnSealed(effect)) {
      return yield* new PrunedWorkerHistoryError(sealed);
    }
  }

  const stagedRuns = new Map<string, Record<string, unknown>>();
  const stagedSubagents = new Map<string, Record<string, unknown>>();
  const stagedThreads = new Map<string, Record<string, unknown>>();

  for (const event of events) {
    const sealed =
      sealedMap.get(event.threadId) ??
      (event.type === "provider-thread.updated" && event.payload.appThreadId !== null
        ? sealedMap.get(event.payload.appThreadId)
        : undefined);
    if (sealed === undefined) continue;

    switch (event.type) {
      case "thread.archived":
      case "thread.unarchived":
      case "thread.deleted":
      case "thread.settled":
      case "thread.unsettled":
      case "thread.snoozed":
      case "thread.unsnoozed":
      case "thread.pinned":
      case "thread.unpinned":
      case "thread.auto-settle-set":
      case "thread.pin-reordered":
      case "thread.active-reordered":
      case "thread.tags-updated":
      case "thread.tool-overrides-updated":
      case "thread.visited":
      case "thread.visit-recorded":
      case "thread.marked-unread":
      case "thread.pull-request-synced":
      case "thread.pull-request-link-updated":
      case "thread.issue-synced":
      case "thread.runtime-mode-updated":
      case "thread.interaction-mode-updated":
      case "thread.model-selection-updated":
      case "provider-session.detached":
        break;

      case "provider-session.updated": {
        if (!isTerminalProviderSessionEvent(event)) {
          return yield* new PrunedWorkerHistoryError(sealed);
        }
        break;
      }

      case "run.updated": {
        if (
          event.payload.delegatedCompletion?.disposition !== "disposed" ||
          event.payload.delegatedCompletion.delivery !== null
        ) {
          return yield* new PrunedWorkerHistoryError(sealed);
        }
        const { existing, next } = yield* loadStagedTransition(
          stagedRuns,
          event.payload.id,
          sealed,
          sql<{ readonly payload_json: string }>`
            SELECT payload_json
            FROM orchestration_v2_projection_runs
            WHERE run_id = ${event.payload.id}
              AND thread_id = ${event.threadId}
            LIMIT 1
          `,
          encodeRunJson(event.payload),
        );
        const { delegatedCompletion: _a, ...existingRest } = existing;
        const { delegatedCompletion: _b, ...nextRest } = next;
        if (!jsonDeepEqual(existingRest, nextRest)) {
          return yield* new PrunedWorkerHistoryError(sealed);
        }
        stagedRuns.set(event.payload.id, next);
        break;
      }

      case "subagent.updated": {
        if (
          event.payload.completionDelivery?.state !== "disposed" ||
          event.payload.completionDelivery.observedByRunId !== null
        ) {
          return yield* new PrunedWorkerHistoryError(sealed);
        }
        const { existing, next } = yield* loadStagedTransition(
          stagedSubagents,
          event.payload.id,
          sealed,
          sql<{ readonly payload_json: string }>`
            SELECT payload_json
            FROM orchestration_v2_projection_subagents
            WHERE subagent_id = ${event.payload.id}
              AND thread_id = ${event.threadId}
            LIMIT 1
          `,
          encodeSubagentJson(event.payload),
        );
        const { completionDelivery: _a, updatedAt: _u1, ...existingRest } = existing;
        const { completionDelivery: _b, updatedAt: _u2, ...nextRest } = next;
        if (!jsonDeepEqual(existingRest, nextRest)) {
          return yield* new PrunedWorkerHistoryError(sealed);
        }
        stagedSubagents.set(event.payload.id, next);
        break;
      }

      case "thread.guest-share-updated": {
        if ((event.payload.guestShare ?? null) !== null) {
          return yield* new PrunedWorkerHistoryError(sealed);
        }
        break;
      }

      case "thread.metadata-updated": {
        const { existing, next } = yield* loadStagedTransition(
          stagedThreads,
          event.threadId,
          sealed,
          sql<{ readonly payload_json: string }>`
            SELECT payload_json
            FROM orchestration_v2_projection_threads
            WHERE thread_id = ${event.threadId}
            LIMIT 1
          `,
          encodeAppThreadJson(event.payload),
        );
        const titleRegenNewlyNonNull =
          (next.titleRegeneration ?? null) !== null &&
          !jsonDeepEqual(existing.titleRegeneration ?? null, next.titleRegeneration ?? null);
        const handoffChanged = !jsonDeepEqual(existing.handoff ?? null, next.handoff ?? null);
        const limitRecoveryNewlyArmed =
          isArmedLimitRecoveryJson(next.limitRecovery) &&
          !jsonDeepEqual(existing.limitRecovery ?? null, next.limitRecovery ?? null);
        const rollbackMutated =
          !jsonDeepEqual(existing.rollbackFailure ?? null, next.rollbackFailure ?? null) ||
          !jsonDeepEqual(existing.rollbackRequestId ?? null, next.rollbackRequestId ?? null);
        const providerChanged = existing.providerInstanceId !== next.providerInstanceId;
        if (
          titleRegenNewlyNonNull ||
          handoffChanged ||
          limitRecoveryNewlyArmed ||
          rollbackMutated ||
          providerChanged
        ) {
          return yield* new PrunedWorkerHistoryError(sealed);
        }
        stagedThreads.set(event.threadId, next);
        break;
      }

      case "thread.created":
      case "thread.provider-switched":
      case "run.created":
      case "run.background-work-cancelled":
      case "run.output-submitted":
      case "run-attempt.created":
      case "run-attempt.updated":
      case "node.updated":
      case "provider-session.attached":
      case "provider-thread.updated":
      case "provider-turn.updated":
      case "runtime-request.updated":
      case "message.updated":
      case "turn-item.updated":
      case "plan.updated":
      case "checkpoint-scope.created":
      case "checkpoint.captured":
      case "checkpoint.rollback-requested":
      case "context-handoff.updated":
      case "context-transfer.created":
      case "context-transfer.updated":
        return yield* new PrunedWorkerHistoryError(sealed);

      default: {
        const exhaustive: never = event;
        return exhaustive;
      }
    }
  }
});
