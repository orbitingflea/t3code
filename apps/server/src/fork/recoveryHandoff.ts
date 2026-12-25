import { EventId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ContextHandoff as Handoff,
  OrchestrationV2DomainEvent as DomainEvent,
  OrchestrationV2ProviderThread as ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import type { ProjectionStoreV2Shape } from "../orchestration-v2/ProjectionStore.ts";

export function unconfirmedRecovery(
  handoff: Handoff,
  status: "pending" | "failed" | "deferred" | "waiting",
): Handoff {
  if (!handoff.recovery) return handoff;
  const { previousNativeThreadId, nativeThreadId, reason } = handoff.recovery;
  return { ...handoff, recovery: { previousNativeThreadId, nativeThreadId, reason, status } };
}

export function recoveryDeliveries(batch: ReadonlyArray<Handoff>): ReadonlyArray<Handoff> {
  if (!batch.some((handoff) => handoff.recovery)) return batch;
  const delivered = new Set(batch.flatMap((handoff) => handoff.delivery?.itemIds ?? []));
  const omitted = new Set(
    batch.flatMap((handoff) => [
      ...(handoff.history?.omittedItemIds ?? []),
      ...(handoff.delivery?.omittedItemIds ?? []),
    ]),
  );
  for (const id of delivered) omitted.delete(id);
  // Each handoff counts the same oldest rows, so the largest count covers them all.
  const unreadOmitted = Math.max(
    0,
    ...batch.map(
      ({ history }) => (history?.omittedItems ?? 0) - (history?.omittedItemIds?.length ?? 0),
    ),
  );
  return batch.map((handoff): Handoff => {
    const { delivery, recovery } = handoff;
    if (!recovery || !delivery) return handoff;
    if (delivery.status === "pending") return unconfirmedRecovery(handoff, "pending");
    return {
      ...handoff,
      recovery: {
        ...recovery,
        status: delivery.status,
        deliveredItemCount: delivered.size,
        omittedItemCount: omitted.size + unreadOmitted,
      },
    };
  });
}

export function trackDelivery<E>(
  handoffs: ReadonlyArray<Handoff>,
  target: ProviderThread,
  persist: (handoff: Handoff) => Effect.Effect<void, E>,
) {
  const targetsSession = (handoff: Handoff) =>
    !handoff.recovery || handoff.recovery.nativeThreadId === target.nativeThreadRef?.nativeId;
  const pending = new Map(
    handoffs
      .filter((h) => h.recovery && targetsSession(h) && !("deliveredItemCount" in h.recovery))
      .map((h) => [h.id, h]),
  );
  return {
    targetsSession,
    persist: Effect.fn("recoveryHandoff.persist")(function* (handoff: Handoff) {
      if (!targetsSession(handoff)) return;
      yield* persist(handoff);
      if (!handoff.recovery) return;
      if ("deliveredItemCount" in handoff.recovery || handoff.recovery.status === "failed")
        pending.delete(handoff.id);
      else pending.set(handoff.id, handoff);
    }),
    failed: () =>
      Effect.forEach(
        Array.from(pending.values()),
        (handoff) => persist(unconfirmedRecovery(handoff, "failed")),
        { discard: true },
      ).pipe(Effect.ignore({ log: true })),
  };
}

export const recoveryRowEvents = Effect.fn("recoveryRowEvents")(function* (
  events: ReadonlyArray<DomainEvent>,
  getTurnItem: ProjectionStoreV2Shape["getTurnItem"],
) {
  let result: DomainEvent[] | undefined;
  for (const [index, event] of events.entries()) {
    if (event.type !== "context-handoff.updated" || !event.payload.recovery) {
      result?.push(event);
      continue;
    }
    result ??= events.slice(0, index);
    const handoff = event.payload;
    const recovery = event.payload.recovery;
    const cleared = !handoff.delivery && "deliveredItemCount" in recovery;
    const status = cleared ? "waiting" : recovery.status;
    result.push(cleared ? { ...event, payload: unconfirmedRecovery(handoff, "waiting") } : event);
    const row = yield* getTurnItem({
      threadId: event.threadId,
      itemId: derive.runSignalTurnItem({
        runId: handoff.targetRunId,
        signal: handoff.fromProviderThreadIds.includes(handoff.toProviderThreadId)
          ? "resume-fallback-handoff"
          : `context-handoff:${handoff.id}`,
      }),
    });
    if (row?.type !== "handoff" || row.contextHandoffId !== handoff.id) continue;
    const rowStatus =
      status === "inline" || status === "injected"
        ? "completed"
        : status === "pending"
          ? "running"
          : status === "failed"
            ? "failed"
            : "waiting";
    if (row.status === rowStatus) continue;
    result.push({
      ...event,
      id: EventId.make(`${event.id}:recovery`),
      type: "turn-item.updated",
      runId: row.runId ?? handoff.targetRunId,
      payload: {
        ...row,
        status: rowStatus,
        completedAt: rowStatus === "completed" || rowStatus === "failed" ? event.occurredAt : null,
        updatedAt: event.occurredAt,
      },
    });
  }
  return result ?? events;
});
