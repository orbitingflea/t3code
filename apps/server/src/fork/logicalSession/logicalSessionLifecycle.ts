import { CommandId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { voiceParentThreadIdOf } from "@t3tools/contracts/fork/voiceDuplex";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as SecureRandom from "effect/crypto/SecureRandom";

import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../../serverActivation.ts";
import type { LogicalSessionStore } from "./LogicalSessionStore.ts";

const FORCE_STOP_REASON = "Force stopped by user";
const MAX_HANDLED_STOP_RUNS = 256;

export interface LogicalSessionLifecycleDeps {
  readonly store: Pick<
    LogicalSessionStore,
    "hasSession" | "nonPrimaryPhysicalThreads" | "bumpGeneration" | "resetForRollback"
  >;
  readonly threads: Pick<
    ThreadManagementService.ThreadManagementService["Service"],
    "streamReactorEvents" | "getThreadShell" | "forceStopThread" | "dispatch"
  >;
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly onSessionInterrupted: (threadId: ThreadId) => Effect.Effect<void>;
  readonly onRunnerReset: (physicalThreadId: ThreadId) => void;
  readonly onRunCompleted?: (run: OrchestrationV2Run) => Effect.Effect<void>;
}

/**
 * Drives logical-session stop, rollback, and deletion from committed OrchestratorV2 domain events.
 */
export const startLogicalSessionLifecycle: (
  deps: LogicalSessionLifecycleDeps,
) => Effect.Effect<void, never, Scope.Scope> = Effect.fn("LogicalSessionLifecycle.start")(
  function* ({ store, threads, random, onSessionInterrupted, onRunnerReset, onRunCompleted }) {
    const scope = yield* Effect.scope;
    /** Maps each runId already handled to whether force-stop was already applied. */
    const handledStopRuns = new Map<RunId, boolean>();
    const handledCompletedRuns = new Set<RunId>();
    const lastRollbackAtByThread = new Map<ThreadId, number>();

    const shouldHandleCompleted = (runId: RunId) => {
      if (handledCompletedRuns.has(runId)) return false;
      if (handledCompletedRuns.size >= MAX_HANDLED_STOP_RUNS) {
        const oldest = handledCompletedRuns.values().next().value;
        if (oldest !== undefined) handledCompletedRuns.delete(oldest);
      }
      handledCompletedRuns.add(runId);
      return true;
    };

    const shouldHandleStop = (runId: RunId | null | undefined, force: boolean) => {
      if (runId == null) return true;
      const previousForce = handledStopRuns.get(runId);
      if (previousForce === true || (previousForce === false && !force)) return false;
      if (handledStopRuns.size >= MAX_HANDLED_STOP_RUNS) {
        const oldest = handledStopRuns.keys().next().value;
        if (oldest !== undefined) handledStopRuns.delete(oldest);
      }
      handledStopRuns.set(runId, force);
      return true;
    };

    const stopPhysicalRunner = Effect.fn("LogicalSessionLifecycle.stopPhysicalRunner")(function* (
      physicalThreadId: ThreadId,
      force: boolean,
    ) {
      const shell = yield* threads
        .getThreadShell(physicalThreadId)
        .pipe(Effect.catchCause(() => Effect.succeed(null)));
      if (shell === null || shell.deletedAt != null) return;
      if (force) {
        yield* threads.forceStopThread({ threadId: physicalThreadId }).pipe(Effect.ignore);
      }
      yield* threads
        .dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`logical-stop:${yield* random.uuidV4()}`),
          threadId: physicalThreadId,
        })
        .pipe(Effect.ignore);
    });

    const stopSession = Effect.fn("LogicalSessionLifecycle.stopSession")(function* (
      threadId: ThreadId,
      force: boolean,
    ) {
      if (!(yield* store.hasSession(threadId).pipe(Effect.orElseSucceed(() => false)))) return;
      const physicalThreads = yield* store
        .nonPrimaryPhysicalThreads(threadId)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ThreadId>));
      yield* store.bumpGeneration(threadId, "stopped").pipe(Effect.ignore({ log: "Warn" }));
      yield* onSessionInterrupted(threadId);
      for (const physicalThreadId of physicalThreads) {
        yield* stopPhysicalRunner(physicalThreadId, force);
      }
    });

    const resetSession = Effect.fn("LogicalSessionLifecycle.resetSession")(function* (
      threadId: ThreadId,
      deleting: boolean,
    ) {
      if (!(yield* store.hasSession(threadId).pipe(Effect.orElseSucceed(() => false)))) return;
      const physicalThreads = yield* store
        .nonPrimaryPhysicalThreads(threadId)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ThreadId>));
      yield* store.resetForRollback(threadId).pipe(Effect.ignore({ log: "Warn" }));
      yield* onSessionInterrupted(threadId);
      for (const physicalThreadId of physicalThreads) {
        onRunnerReset(physicalThreadId);
        yield* stopPhysicalRunner(physicalThreadId, false);
        if (deleting) {
          yield* threads
            .dispatch({
              type: "thread.delete",
              commandId: CommandId.make(`logical-delete:${yield* random.uuidV4()}`),
              threadId: physicalThreadId,
            })
            .pipe(Effect.ignore);
        }
      }
    });

    const handleDomainEvent = Effect.fn("LogicalSessionLifecycle.handleDomainEvent")(function* (
      event: OrchestrationV2DomainEvent,
    ) {
      switch (event.type) {
        case "thread.deleted":
          lastRollbackAtByThread.delete(event.threadId);
          return yield* resetSession(event.threadId, true);
        case "run.updated":
          if (event.payload.status === "rolled_back") {
            const rollbackAt = DateTime.toEpochMillis(event.occurredAt);
            if (lastRollbackAtByThread.get(event.threadId) === rollbackAt) return;
            lastRollbackAtByThread.set(event.threadId, rollbackAt);
            return yield* resetSession(event.threadId, false);
          }
          if (event.payload.status === "interrupted") {
            if (!shouldHandleStop(event.payload.id, false)) return;
            return yield* stopSession(event.threadId, false);
          }
          if (
            event.payload.status === "completed" &&
            onRunCompleted !== undefined &&
            shouldHandleCompleted(event.payload.id)
          ) {
            const sessionThreadId = voiceParentThreadIdOf(event.threadId) ?? event.threadId;
            if (yield* store.hasSession(sessionThreadId).pipe(Effect.orElseSucceed(() => false))) {
              yield* onRunCompleted(event.payload).pipe(Effect.ignoreCause, Effect.forkIn(scope));
            }
          }
          return;
        case "turn-item.updated":
          if (
            event.payload.type === "run_interrupt_request" &&
            event.payload.status !== "cancelled"
          ) {
            const force = event.payload.message === FORCE_STOP_REASON;
            if (!shouldHandleStop(event.runId, force)) return;
            return yield* stopSession(event.threadId, force);
          }
          if (
            event.payload.type === "run_interrupt_result" &&
            event.payload.message === FORCE_STOP_REASON
          ) {
            if (!shouldHandleStop(event.runId, true)) return;
            return yield* stopSession(event.threadId, true);
          }
          return;
        case "provider-session.detached":
          if (event.payload.reason === FORCE_STOP_REASON) {
            return yield* stopSession(event.threadId, true);
          }
          return;
        default:
          return;
      }
    });

    yield* forkParked(
      Stream.runForEach(threads.streamReactorEvents("withTurnItems"), (event) =>
        handleDomainEvent(event).pipe(Effect.ignoreCause),
      ),
    );
  },
);
