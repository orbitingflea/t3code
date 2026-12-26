import type {
  OrchestrationV2ContextHandoff as Handoff,
  OrchestrationV2DomainEvent as DomainEvent,
  OrchestrationV2ProviderThread as ProviderThread,
  OrchestrationV2Run as Run,
  OrchestrationV2TurnItem as TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { IdAllocatorV2Allocate } from "@t3tools/provider-core/server/IdAllocator";
import { ProviderAdapterProtocolError } from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { AcpRequestError } from "effect-acp/errors";

import { CLAUDE_PROVIDER } from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { isCodexThreadNotFoundError } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";

type Recovery = NonNullable<Handoff["recovery"]>;
const isAcpRequestError = Schema.is(AcpRequestError);
const isProtocolError = Schema.is(ProviderAdapterProtocolError);

export function failureReason(
  error: unknown,
  loadMethods: ReadonlySet<unknown>,
  fallback: "resume_failed" | "native_session_lost_on_start",
): Recovery["reason"] {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (!seen.has(current)) {
    seen.add(current);
    if (
      (isCodexThreadNotFoundError(current) &&
        Predicate.hasProperty(current, "method") &&
        current.method === "thread/resume") ||
      (isAcpRequestError(current) && loadMethods.has(current.method) && current.code === -32002) ||
      Predicate.isTagged(current, "ClaudeConversationNotFoundError") ||
      (isProtocolError(current) &&
        current.driver === CLAUDE_PROVIDER &&
        Predicate.hasProperty(current.payload, "nativeSessionNotFound") &&
        current.payload.nativeSessionNotFound === true)
    )
      return "native_session_not_found";
    if (!Predicate.hasProperty(current, "cause")) break;
    current = current.cause;
  }
  return fallback;
}

export function uncovered(handoffs: ReadonlyArray<Handoff>, run: Run) {
  const through = handoffs.reduce(
    (ordinal, handoff) =>
      handoff.toProviderThreadId === run.providerThreadId &&
      handoff.recovery &&
      "deliveredItemCount" in handoff.recovery
        ? Math.max(ordinal, handoff.coveredRunOrdinals.to)
        : ordinal,
    0,
  );
  return (handoff: Handoff, source: Run) => !handoff.recovery || source.ordinal > through;
}

export function updateRewound(handoffs: ReadonlyArray<Handoff>, handoff: Handoff) {
  return handoffs.map((current) => (current.id === handoff.id ? handoff : current));
}

interface Records {
  readonly handoff: Handoff | undefined;
  readonly turnItem: Extract<TurnItem, { type: "handoff" }> | undefined;
  readonly events: ReadonlyArray<DomainEvent>;
}

export function forRun<E, R>(
  run: Run,
  slashCommand: boolean,
  allocate: IdAllocatorV2Allocate["event"],
  prepare: () => Effect.Effect<Records, E, R>,
) {
  return Effect.fn("recoverySession.forRun")(function* (
    previous: ProviderThread,
    replacement: ProviderThread,
    reason: Recovery["reason"],
  ) {
    const records = yield* prepare();
    const previousNativeThreadId = previous.nativeThreadRef?.nativeId;
    const nativeThreadId = replacement.nativeThreadRef?.nativeId;
    if (
      records.handoff === undefined ||
      !previousNativeThreadId ||
      !nativeThreadId ||
      previousNativeThreadId === nativeThreadId
    )
      return records;

    const { turnItem, events } = records;
    const updatedAt = turnItem ? records.handoff.updatedAt : yield* DateTime.now;
    const handoff: Handoff = {
      ...records.handoff,
      updatedAt,
      recovery: {
        previousNativeThreadId,
        nativeThreadId,
        reason,
        status: slashCommand ? "deferred" : "waiting",
      },
    };
    if (!turnItem) {
      const event: DomainEvent = {
        id: yield* allocate({ threadId: run.threadId }),
        type: "context-handoff.updated",
        threadId: run.threadId,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: updatedAt,
        payload: handoff,
      };
      return { handoff, turnItem, events: [event] };
    }
    return {
      handoff,
      turnItem: { ...turnItem, status: "waiting" as const, completedAt: null },
      events: events.map((event) =>
        event.type === "context-handoff.updated" ? { ...event, payload: handoff } : event,
      ),
    };
  });
}
