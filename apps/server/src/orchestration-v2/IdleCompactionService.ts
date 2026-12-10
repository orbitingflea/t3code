import {
  CommandId,
  IDLE_COMPACTION_TEXT,
  type OrchestrationV2Run,
  resolveProjectProviderInstanceEnabled,
<<<<<<< d08a6773e53b8e2e1bc6132271685179d156eade
=======
  scheduledTaskThreadMode,
  type RunId,
>>>>>>> 2a72675ef3aac2e2a652f1a872e15a88353d2a7a
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Stream from "effect/Stream";

<<<<<<< d08a6773e53b8e2e1bc6132271685179d156eade
import {
  idleCompactionHeld,
  idleCompactionMessageId,
  resolveIdleCompactionPolicy,
} from "../fork/idleCompaction/idleCompactionLevels.ts";
import * as LastUserInput from "../fork/idleCompaction/lastUserInput.ts";
=======
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
>>>>>>> 2a72675ef3aac2e2a652f1a872e15a88353d2a7a
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { idleCompactionWindow } from "./IdleCompaction.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/**
<<<<<<< d08a6773e53b8e2e1bc6132271685179d156eade
 * Beta: when a run completes on a Claude instance set to compact before the cache expires, waits
 * until shortly before its prompt cache expires and sends `/compact` as a visible T3 Code turn.
 * Timers live in memory, so a server restart skips compactions that were still waiting. With
 * "Compact when idle" it also compacts at the idle level, whichever is due first.
=======
 * Sends `/compact` to an idle Claude thread shortly before its prompt cache expires, or right
 * away when its scheduled task fires again after expiry (Codex's cache never expires). Timers
 * live in memory, so a restart skips compactions still waiting.
>>>>>>> 2a72675ef3aac2e2a652f1a872e15a88353d2a7a
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
<<<<<<< d08a6773e53b8e2e1bc6132271685179d156eade
  const lastUserInput = yield* LastUserInput.LastUserInput;

  const compactWhenDue = Effect.fn("IdleCompactionService.compactWhenDue")(
    function* (threadId: ThreadId, completedRun: OrchestrationV2Run) {
      if (idleCompactionHeld(completedRun)) return;
      let runId = completedRun.id;
=======
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;

  /** When the scheduled task that sent this run fires again in the same session, or null. */
  const nextScheduledRunMs = Effect.fn("IdleCompactionService.nextScheduledRunMs")(function* (
    threadId: ThreadId,
    userMessageId: MessageId,
  ) {
    const message = (yield* projections.getMessagesById(threadId, [userMessageId])).get(
      userMessageId,
    );
    if (message?.scheduledTaskId === undefined) return null;
    const task = yield* scheduledTasks.findSettled(message.scheduledTaskId);
    if (
      task === null ||
      !task.enabled ||
      task.threadId !== threadId ||
      scheduledTaskThreadMode(task) !== "continue" ||
      task.nextRunAt === null
    )
      return null;
    const nextRunMs = Date.parse(task.nextRunAt);
    return Number.isFinite(nextRunMs) ? nextRunMs : null;
  });

  const compactWhenDue = Effect.fn("IdleCompactionService.compactWhenDue")(
    function* (
      threadId: ThreadId,
      completedRun: { readonly id: RunId; readonly userMessageId: MessageId },
    ) {
      let run = completedRun;
>>>>>>> 2a72675ef3aac2e2a652f1a872e15a88353d2a7a
      // Loops after the wait or a retarget: the thread may have moved on.
      while (true) {
        const current = yield* settings.getSettings;
        const thread = yield* projections.getThread(threadId);
<<<<<<< d08a6773e53b8e2e1bc6132271685179d156eade
        if (
          resolveIdleCompactionPolicy(current, thread.providerInstanceId) === null ||
=======
        const claudeInstance = Object.hasOwn(current.providerInstances, thread.providerInstanceId)
          ? current.providerInstances[thread.providerInstanceId]?.driver === "claudeAgent"
          : thread.providerInstanceId === "claudeAgent";
        const mode = resolveIdleCompaction(current, thread.providerInstanceId);
        if (
          !claudeInstance ||
          mode === "off" ||
>>>>>>> 2a72675ef3aac2e2a652f1a872e15a88353d2a7a
          !resolveProjectProviderInstanceEnabled(
            current,
            thread.projectId,
            thread.providerInstanceId,
          )
        )
          return;
        const nextRunMs = yield* nextScheduledRunMs(threadId, run.userMessageId);
        if (mode !== "beforeCacheExpires" && nextRunMs === null) return;
        const activeProviderThreadIds =
          thread.activeProviderThreadId === null ? [] : [thread.activeProviderThreadId];
        const records = yield* projections.getThreadRecords(
          threadId,
          [
            "runs",
            "messages",
            "providerThreads",
            "providerTurns",
            "runtimeRequests",
            "turnItems",
            "contextTransfers",
          ],
          {
            messageRunIds: [run.id],
            turnItemStatuses: ["pending", "running", "waiting"],
            // The latest run, active runs that hold background work, and rolled-back runs whose
            // items it ignores.
            runStatuses: ["preparing", "starting", "running", "rolled_back"],
            includeLatestRun: true,
            // Without an active provider thread there is no session to compact.
            providerThreadIds: activeProviderThreadIds,
            providerTurnThreadIds: activeProviderThreadIds,
            latestProviderTurnUsageOnly: true,
            runtimeRequestStatuses: ["pending"],
            contextTransferStatuses: ["pending"],
          },
        );
<<<<<<< d08a6773e53b8e2e1bc6132271685179d156eade
        const policy = resolveIdleCompactionPolicy(current, records.thread.providerInstanceId);
        if (
          policy === null ||
=======
        const recordsMode = resolveIdleCompaction(current, records.thread.providerInstanceId);
        if (
          recordsMode === "off" ||
          (recordsMode !== "beforeCacheExpires" && nextRunMs === null) ||
>>>>>>> 2a72675ef3aac2e2a652f1a872e15a88353d2a7a
          !resolveProjectProviderInstanceEnabled(
            current,
            records.thread.projectId,
            records.thread.providerInstanceId,
          )
        )
          return;
        const latestRun = records.runs
          .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
          .reduce<(typeof records.runs)[number] | undefined>(
            (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
            undefined,
          );
        // A late update for an earlier run replaced the latest run's timer, so take it over.
        if (latestRun?.status === "completed" && latestRun.id !== run.id) {
          run = latestRun;
          continue;
        }
        const lastUserInputMs =
          policy.driver === "claudeAgent" ? yield* lastUserInput.atMs(threadId) : null;
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
<<<<<<< d08a6773e53b8e2e1bc6132271685179d156eade
        const window = idleCompactionWindow(records, nowMs, policy, lastUserInputMs);
        if (window?.runId !== runId) return;
        if (nowMs < window.startMs) {
=======
        const window = idleCompactionWindow(records, nowMs);
        if (window?.runId !== run.id) return;
        // The next scheduled run would miss the cache, so compact while it is warm.
        const compactNow = nextRunMs !== null && nextRunMs > window.endMs;
        if (!compactNow && recordsMode !== "beforeCacheExpires") return;
        // Dispatch treats the run as busy until its turn-end capture commits, and that commit
        // reports the run again, with its checkpoint, before the capture effect settles.
        if (
          compactNow &&
          !latestRun?.checkpointId &&
          (yield* orchestrator.hasUnsettledCheckpointCapture(threadId))
        )
          return;
        if (!compactNow && nowMs < window.startMs) {
>>>>>>> 2a72675ef3aac2e2a652f1a872e15a88353d2a7a
          yield* Effect.sleep(Duration.millis(window.startMs - nowMs));
          continue;
        }
        // Turn-end checkpoint capture holds the latest run as waiting in dispatchMessage; wait
        // for it to settle and re-check idleness so the command receipt is not burned on a no-op.
        if (
          latestRun?.checkpointId === null &&
          (yield* orchestrator.awaitLatestRunCapture(threadId))
        ) {
          continue;
        }
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          // One compaction per completed run, even across duplicate events.
<<<<<<< d08a6773e53b8e2e1bc6132271685179d156eade
          commandId: CommandId.make(`server:idle-compact:${threadId}:${runId}`),
          messageId: idleCompactionMessageId(window.level, threadId, runId),
=======
          commandId: CommandId.make(`server:idle-compact:${threadId}:${run.id}`),
          messageId: MessageId.make(`idle-compact:${threadId}:${run.id}`),
>>>>>>> 2a72675ef3aac2e2a652f1a872e15a88353d2a7a
          threadId,
          text: IDLE_COMPACTION_TEXT,
          attachments: [],
          createdBy: "agent",
          creationSource: "server",
          idleCompaction: "beforeCacheExpires",
          dispatchMode: { type: "start_immediately" },
        });
        return;
      }
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) => Effect.logWarning("idle compaction skipped", { threadId, cause })),
      ),
  );

  const start = Effect.fn("IdleCompactionService.start")(function* () {
    // Keyed by thread: a newer completed run replaces the waiting timer.
    const timers = yield* FiberMap.make<ThreadId>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "run.updated" && event.payload.status === "completed"
          ? FiberMap.run(timers, event.threadId, compactWhenDue(event.threadId, event.payload))
          : Effect.void,
      ),
    );
  });
  return { start };
});
