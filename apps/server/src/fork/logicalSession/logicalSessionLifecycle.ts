import { CommandId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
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
}

/**
 * Drives logical-session stop, rollback, and deletion from committed OrchestratorV2 domain events.
 */
export const startLogicalSessionLifecycle: (
  deps: LogicalSessionLifecycleDeps,
) => Effect.Effect<void, never, Scope.Scope> = Effect.fn("LogicalSessionLifecycle.start")(
  function* ({ store, threads, random, onSessionInterrupted, onRunnerReset }) {
    const handledStopRuns = new Set<RunId>();
    const lastRollbackAtByThread = new Map<ThreadId, number>();

    const rememberStoppedRun = (runId: RunId | null | undefined) => {
      if (runId == null) return false;
      if (handledStopRuns.has(runId)) return true;
      if (handledStopRuns.size >= MAX_HANDLED_STOP_RUNS) {
        const oldest = handledStopRuns.values().next().value;
        if (oldest !== undefined) handledStopRuns.delete(oldest);
      }
      handledStopRuns.add(runId);
      return false;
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
      yield* store
        .resetForRollback(threadId, { deleteNonPrimaryRunners: deleting })
        .pipe(Effect.ignore({ log: "Warn" }));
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
            if (rememberStoppedRun(event.payload.id)) return;
            return yield* stopSession(event.threadId, false);
          }
          return;
        case "turn-item.updated":
          if (
            event.payload.type === "run_interrupt_request" &&
            event.payload.status !== "cancelled"
          ) {
            rememberStoppedRun(event.runId);
            return yield* stopSession(event.threadId, event.payload.message === FORCE_STOP_REASON);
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
