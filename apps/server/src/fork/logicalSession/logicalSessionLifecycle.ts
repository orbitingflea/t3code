import { CommandId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  LogicalRunnerRole,
  LogicalSessionRunner,
} from "@t3tools/contracts/fork/logicalSession";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { isHiddenThread } from "@t3tools/contracts/fork/sidebarHidden";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as SecureRandom from "effect/crypto/SecureRandom";

import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../../serverActivation.ts";
import { makeHiddenOrganizeCommand } from "../sidebarHidden/SidebarHidden.ts";
import type { LogicalRunners } from "./logicalRunners.ts";
import type { LogicalSessionStore } from "./LogicalSessionStore.ts";

const FORCE_STOP_REASON = "Force stopped by user";
/** The user's next message replaced the main agent's turn; the work in the chat goes on. */
const REPLACED_TURN_REASONS: ReadonlySet<string> = new Set([
  "Stopped to send a new message",
  "Stopped to apply /goal",
]);
const MAX_HANDLED_STOP_RUNS = 256;

/** What ended a run, by how much of the chat it ends; only a stronger cause is handled again. */
const StopLevel = { cutOff: 0, replaced: 1, stopped: 2, forced: 3 } as const;
type StopLevel = (typeof StopLevel)[keyof typeof StopLevel];

export interface LogicalSessionLifecycleDeps {
  readonly store: Pick<
    LogicalSessionStore,
    | "hasSession"
    | "listRunners"
    | "resolveRunnerByPhysicalThread"
    | "bumpGeneration"
    | "resetForRollback"
    | "removeWorker"
  >;
  readonly threads: Pick<
    ThreadManagementService.ThreadManagementService["Service"],
    "streamReactorEvents" | "getThreadShell" | "getThreadRecords" | "forceStopThread" | "dispatch"
  >;
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly runners: Pick<LogicalRunners, "relayUserMessage" | "announceFailure">;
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
  function* ({
    store,
    threads,
    random,
    runners,
    onSessionInterrupted,
    onRunnerReset,
    onRunCompleted,
  }) {
    const scope = yield* Effect.scope;
    const handledStopRuns = new Map<RunId, StopLevel>();
    /** Hidden threads listed here because they ask; one the user listed stays as it is. */
    const shownToAsk = new Set<ThreadId>();
    const handledEndedRuns = new Set<RunId>();
    const lastRollbackAtByThread = new Map<ThreadId, number>();

    const shouldHandleEnd = (runId: RunId) => {
      if (handledEndedRuns.has(runId)) return false;
      if (handledEndedRuns.size >= MAX_HANDLED_STOP_RUNS) {
        const oldest = handledEndedRuns.values().next().value;
        if (oldest !== undefined) handledEndedRuns.delete(oldest);
      }
      handledEndedRuns.add(runId);
      return true;
    };

    const shouldHandleStop = (runId: RunId | null | undefined, level: StopLevel) => {
      if (runId == null) return true;
      if (level <= (handledStopRuns.get(runId) ?? -1)) return false;
      if (handledStopRuns.size >= MAX_HANDLED_STOP_RUNS) {
        const oldest = handledStopRuns.keys().next().value;
        if (oldest !== undefined) handledStopRuns.delete(oldest);
      }
      handledStopRuns.set(runId, level);
      return true;
    };

    /** Work that waits on other threads must not hold up the next event. */
    const inBackground = <E>(effect: Effect.Effect<void, E>) =>
      effect.pipe(Effect.ignoreCause({ log: "Warn" }), Effect.forkIn(scope), Effect.asVoid);

    const stopPhysicalRunner = Effect.fn("LogicalSessionLifecycle.stopPhysicalRunner")(function* (
      physicalThreadId: ThreadId,
      force = false,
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

    /**
     * Ends the turn a runner is in, and what waits for it. Unlike a stop, this leaves the tasks of
     * its earlier turns running and still owed to it. Returns the turns it ended.
     */
    const cutTurn = Effect.fn("LogicalSessionLifecycle.cutTurn")(function* (threadId: ThreadId) {
      const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
        runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
      });
      const waiting = runs.filter(({ status }) => status === "queued");
      const live = runs.filter(({ status }) => status !== "queued");
      for (const { id: runId } of [...waiting, ...live]) {
        const isQueued = waiting.some(({ id }) => id === runId);
        yield* threads
          .dispatch(
            isQueued
              ? {
                  type: "queued-run.cancel",
                  commandId: CommandId.make(`logical-cut:${yield* random.uuidV4()}`),
                  threadId,
                  runId,
                }
              : {
                  type: "run.interrupt",
                  commandId: CommandId.make(`logical-cut:${yield* random.uuidV4()}`),
                  threadId,
                  runId,
                  discardPendingSteers: true,
                },
          )
          .pipe(Effect.ignore({ log: "Warn" }));
      }
      return live.map(({ id }) => id);
    });

    const dispatchTo = Effect.fn("LogicalSessionLifecycle.dispatchTo")(function* (
      type: "thread.archive" | "thread.delete",
      physicalThreadId: ThreadId,
    ) {
      yield* threads
        .dispatch({
          type,
          commandId: CommandId.make(`logical-end:${yield* random.uuidV4()}`),
          threadId: physicalThreadId,
        })
        .pipe(Effect.ignore);
    });

    /** The runners of a chat besides the agent of its own thread. */
    const otherRunners = (threadId: ThreadId) =>
      store.listRunners(threadId).pipe(
        Effect.map((all) => all.filter(({ role }) => role !== "primary")),
        Effect.orElseSucceed((): ReadonlyArray<LogicalSessionRunner> => []),
      );

    const stopSession = Effect.fn("LogicalSessionLifecycle.stopSession")(function* (
      threadId: ThreadId,
      force: boolean,
      keeps: ReadonlyArray<LogicalRunnerRole> = [],
    ) {
      if (!(yield* store.hasSession(threadId).pipe(Effect.orElseSucceed(() => false)))) return;
      yield* store.bumpGeneration(threadId, "stopped", keeps).pipe(Effect.ignore({ log: "Warn" }));
      // Read after the bump, so that a runner added just before it is stopped too.
      const others = yield* otherRunners(threadId);
      yield* onSessionInterrupted(threadId);
      for (const { role, status, physicalThreadId } of others) {
        if (status === "removed" || keeps.includes(role)) continue;
        yield* stopPhysicalRunner(physicalThreadId, force);
      }
    });

    /** When the earliest turn that this rollback took back began. */
    const rollbackPointOf = Effect.fn("LogicalSessionLifecycle.rollbackPointOf")(function* (
      threadId: ThreadId,
      rolledBackAt: number,
    ) {
      const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
        runStatuses: ["rolled_back"],
      });
      return Math.min(
        ...runs.flatMap(({ completedAt, startedAt, requestedAt }) =>
          completedAt !== null && DateTime.toEpochMillis(completedAt) === rolledBackAt
            ? [DateTime.toEpochMillis(startedAt ?? requestedAt)]
            : [],
        ),
      );
    });

    /** Tasks of the time rolled back, or of a turn it cut, end, and their results wake nobody. */
    const endRolledBackTasks = Effect.fn("LogicalSessionLifecycle.endRolledBackTasks")(function* (
      threadId: ThreadId,
      rolledBack: { readonly from: number; readonly to: number },
      cutRuns: ReadonlyArray<RunId>,
    ) {
      const { subagents } = yield* threads.getThreadRecords(threadId, ["subagents"]);
      for (const task of subagents) {
        if (task.origin !== "app_owned" || task.startedAt === null) continue;
        const startedAt = DateTime.toEpochMillis(task.startedAt);
        const wasCut = task.runId !== null && cutRuns.includes(task.runId);
        if (!wasCut && (startedAt < rolledBack.from || startedAt > rolledBack.to)) continue;
        const commandId = CommandId.make(`logical-rollback:${yield* random.uuidV4()}`);
        if (task.completionDelivery?.state !== "disposed") {
          yield* threads
            .dispatch({
              type: "delegated_task.completion-delivery.dispose",
              commandId: CommandId.make(`${commandId}:dispose`),
              parentThreadId: threadId,
              taskId: task.id,
            })
            .pipe(Effect.ignore({ log: "Warn" }));
        }
        if (!isOrchestrationV2WorkActive(task.status)) continue;
        if (task.childThreadId !== null) {
          yield* stopPhysicalRunner(task.childThreadId);
        } else if (task.remoteChild !== undefined) {
          yield* threads
            .dispatch({
              type: "delegated_task.remote.complete",
              commandId,
              parentThreadId: threadId,
              taskId: task.id,
              status: "interrupted",
              result: "Stopped because the chat was rolled back.",
            })
            .pipe(Effect.ignore({ log: "Warn" }));
        }
      }
    });

    const resetSession = Effect.fn("LogicalSessionLifecycle.resetSession")(function* (
      threadId: ThreadId,
      rolledBackAt: number | "deleted",
    ) {
      const deleting = rolledBackAt === "deleted";
      if (!(yield* store.hasSession(threadId).pipe(Effect.orElseSucceed(() => false)))) return;
      const before = yield* otherRunners(threadId);
      yield* store.resetForRollback(threadId, deleting).pipe(Effect.ignore({ log: "Warn" }));
      yield* onSessionInterrupted(threadId);
      const removed = new Set(
        (yield* otherRunners(threadId)).flatMap(({ status, runnerId }) =>
          status === "removed" ? [runnerId] : [],
        ),
      );
      const cutRunsByThread = new Map<ThreadId, ReadonlyArray<RunId>>([[threadId, []]]);
      for (const { role, runnerId, status, physicalThreadId } of before) {
        const leaves = removed.has(runnerId);
        if (status !== "removed") {
          onRunnerReset(physicalThreadId);
          if (deleting || leaves || role !== "worker") yield* stopPhysicalRunner(physicalThreadId);
          else cutRunsByThread.set(physicalThreadId, yield* cutTurn(physicalThreadId));
        }
        if (deleting) yield* dispatchTo("thread.delete", physicalThreadId);
        else if (status !== "removed" && leaves) {
          yield* dispatchTo("thread.archive", physicalThreadId);
        }
      }
      if (deleting) return;
      yield* inBackground(
        Effect.gen(function* () {
          const from = yield* rollbackPointOf(threadId, rolledBackAt);
          for (const [id, cutRuns] of cutRunsByThread) {
            yield* endRolledBackTasks(id, { from, to: rolledBackAt }, cutRuns);
          }
        }),
      );
    });

    /** A runner whose own thread the user archived or deleted has left the chat. */
    const forgetWorker = Effect.fn("LogicalSessionLifecycle.forgetWorker")(function* (
      physicalThreadId: ThreadId,
    ) {
      const runner = yield* store.resolveRunnerByPhysicalThread(physicalThreadId);
      if (runner?.role !== "worker" || runner.status === "removed") return;
      yield* store.removeWorker(runner.threadId, runner.runnerId);
    });

    /** A runner's thread is hidden, so it is listed while it waits for the user's answer. */
    const showWhileAsking = Effect.fn("LogicalSessionLifecycle.showWhileAsking")(function* (
      physicalThreadId: ThreadId,
    ) {
      const runner = yield* store.resolveRunnerByPhysicalThread(physicalThreadId);
      if (runner?.role !== "worker" || runner.status === "removed") return;
      const shell = yield* threads.getThreadShell(physicalThreadId);
      if (shell === null) return;
      const asks = shell.pendingRuntimeRequest !== null;
      const hidden = isHiddenThread(shell);
      if (asks) {
        if (!hidden) return;
        shownToAsk.add(physicalThreadId);
      } else if (!shownToAsk.delete(physicalThreadId) || hidden || shell.pinnedAt != null) {
        return;
      }
      yield* threads.dispatch(
        makeHiddenOrganizeCommand(
          {
            commandId: CommandId.make(`logical-ask:${yield* random.uuidV4()}`),
            threadId: physicalThreadId,
          },
          asks ? "unhide" : "hide",
        ),
      );
    });

    const handleDomainEvent = Effect.fn("LogicalSessionLifecycle.handleDomainEvent")(function* (
      event: OrchestrationV2DomainEvent,
    ) {
      switch (event.type) {
        case "thread.deleted":
          lastRollbackAtByThread.delete(event.threadId);
          shownToAsk.delete(event.threadId);
          yield* forgetWorker(event.threadId);
          return yield* resetSession(event.threadId, "deleted");
        case "thread.archived":
          yield* forgetWorker(event.threadId);
          return yield* stopSession(event.threadId, false);
        case "run.updated":
          // A card can stop asking because its run ended, which leaves the card as it is.
          if (shownToAsk.has(event.threadId)) yield* showWhileAsking(event.threadId);
          if (event.payload.status === "rolled_back") {
            const rollbackAt = DateTime.toEpochMillis(event.occurredAt);
            if (lastRollbackAtByThread.get(event.threadId) === rollbackAt) return;
            lastRollbackAtByThread.set(event.threadId, rollbackAt);
            return yield* resetSession(event.threadId, rollbackAt);
          }
          if (event.payload.status === "interrupted") {
            if (!shouldHandleStop(event.payload.id, StopLevel.cutOff)) return;
            // Nobody asked for it, as when the server restarts, so the other agents work on.
            return yield* stopSession(event.threadId, false, ["worker"]);
          }
          if (
            (event.payload.status === "completed" || event.payload.status === "failed") &&
            shouldHandleEnd(event.payload.id)
          ) {
            const runner = yield* store.resolveRunnerByPhysicalThread(event.threadId);
            if (runner === undefined) return;
            if (event.payload.status === "failed") {
              return yield* inBackground(runners.announceFailure(event.threadId));
            }
            if (onRunCompleted !== undefined) yield* inBackground(onRunCompleted(event.payload));
          }
          return;
        case "turn-item.updated":
          if (event.payload.type === "user_message") {
            return yield* runners.relayUserMessage(event.threadId, event.payload);
          }
          if (event.payload.type === "secret_request" || event.payload.type === "link_request") {
            return yield* showWhileAsking(event.threadId);
          }
          if (
            event.payload.type === "run_interrupt_request" &&
            event.payload.status !== "cancelled"
          ) {
            const level =
              event.payload.message === FORCE_STOP_REASON
                ? StopLevel.forced
                : REPLACED_TURN_REASONS.has(event.payload.message)
                  ? StopLevel.replaced
                  : StopLevel.stopped;
            if (!shouldHandleStop(event.runId, level)) return;
            return yield* stopSession(
              event.threadId,
              level === StopLevel.forced,
              level === StopLevel.replaced ? ["primary", "worker"] : [],
            );
          }
          if (
            event.payload.type === "run_interrupt_result" &&
            event.payload.message === FORCE_STOP_REASON
          ) {
            if (!shouldHandleStop(event.runId, StopLevel.forced)) return;
            return yield* stopSession(event.threadId, true);
          }
          return;
        case "runtime-request.updated":
          if (event.payload.kind === "auth_refresh") return;
          return yield* showWhileAsking(event.threadId);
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
