import {
  isProviderNativeSubagentThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  OrchestrationV2TurnItemJson,
} from "@t3tools/contracts/orchestrationV2";
import { EventId, type ProviderThreadId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { Quiescence } from "@t3tools/shared/Quiescence";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { scheduledRunTaskId } from "../orchestration-v2/contextBoundary.ts";
import type { StoredEventsCommitHook } from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

const DRIVER_TO_AGENT: Readonly<Record<string, string>> = {
  claudeAgent: "claude",
  codex: "codex",
  antigravity: "agy",
};

type HandledEvent = Extract<
  OrchestrationV2DomainEvent,
  { type: "provider-thread.updated" | "message.updated" }
>;

/** A person's message can join a scheduled turn without any provider thread update. */
const isHandledEvent = (event: OrchestrationV2DomainEvent): event is HandledEvent =>
  event.type === "provider-thread.updated" ||
  (event.type === "message.updated" && isPersonMessage(event.payload));

const isPersonMessage = (message: OrchestrationV2ConversationMessage) =>
  message.role === "user" &&
  message.createdBy === "user" &&
  message.scheduledTaskId === undefined &&
  message.notification === undefined &&
  message.delegatedCompletion === undefined;

interface PublicAgentSessionRecord {
  readonly agent: string;
  readonly sessionId: string;
  readonly threadId: ThreadId;
  readonly scheduledFresh: boolean;
  readonly scheduledTurn: boolean;
  readonly runId?: RunId | undefined;
  readonly verifyEventId?: EventId | undefined;
}

interface QueuedSessionPublish {
  readonly records: ReadonlyArray<PublicAgentSessionRecord>;
  readonly releaseQueued: () => void;
}

const decodeTurnItem = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2TurnItemJson),
);

const encodePublicAgentSessionRecord = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      v: Schema.Literal(1),
      sessionId: Schema.String,
      threadId: ThreadId,
      scheduledFresh: Schema.Boolean,
      scheduledTurn: Schema.optional(Schema.Literal(true)),
      runId: Schema.optional(RunId),
    }),
  ),
);

export const makeCommitHook = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const sql = yield* SqlClient.SqlClient;
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const quiescence = yield* Quiescence;

  const isEventCommitted = (eventId: EventId) =>
    sql.withTransaction(
      sql<{ readonly ok: number }>`
        SELECT 1 AS ok
        FROM orchestration_events
        WHERE event_id = ${eventId}
        LIMIT 1
      `.pipe(Effect.map((rows) => rows.length > 0)),
    );

  const publishRecords = Effect.fn("AgentSessionRegistry.publishRecords")(function* (
    records: ReadonlyArray<PublicAgentSessionRecord>,
  ) {
    for (const record of records) {
      const { agent, sessionId, threadId, scheduledFresh, scheduledTurn, runId, verifyEventId } =
        record;
      yield* Effect.gen(function* () {
        if (verifyEventId !== undefined && !(yield* isEventCommitted(verifyEventId))) {
          return;
        }
        const hash = Hex.encode(
          yield* digest.digest(Digest.sha256, new TextEncoder().encode(sessionId)),
        );
        const filePath = path.join(baseDir, "public", "sessions", `${agent}-${hash}.json`);
        const encoded = yield* encodePublicAgentSessionRecord({
          v: 1,
          sessionId,
          threadId,
          scheduledFresh,
          ...(scheduledTurn ? { scheduledTurn } : {}),
          ...(runId === undefined ? {} : { runId }),
        });
        const contents = `${encoded}\n`;
        // The write syncs the disk, and the next prompt waits for it. Most turns change nothing.
        const current = yield* fileSystem.readFileString(filePath).pipe(Effect.option);
        if (Option.contains(current, contents)) return;
        yield* writeFileStringAtomically({ filePath, contents }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Failed to publish public agent session file", {
            threadId,
            agent,
            error: String(error),
          }),
        ),
      );
    }
  });

  const queue = yield* Queue.unbounded<QueuedSessionPublish, Cause.Done>();
  const workerLoop = Stream.fromQueue(queue).pipe(
    Stream.runForEach((entry) =>
      quiescence.busy(
        Effect.suspend(() => {
          entry.releaseQueued();
          return publishRecords(entry.records);
        }),
      ),
    ),
  );
  yield* Effect.acquireRelease(Effect.forkDetach(workerLoop), (fiber) =>
    Queue.end(queue).pipe(Effect.andThen(Fiber.await(fiber)), Effect.asVoid),
  );

  const affectedProviderThreads = Effect.fnUntraced(function* (event: HandledEvent) {
    if (event.type === "provider-thread.updated") return [event.payload];
    const { threadId, runId } = event.payload;
    if (runId === null) return [];
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
    const run = runs[0];
    if (run === undefined) return [];
    const providerThreadIds = new Set<ProviderThreadId>();
    if (run.providerThreadId !== null) providerThreadIds.add(run.providerThreadId);
    if (run.status === "queued") {
      const { runs: activeRuns } = yield* projections.getThreadRecords(threadId, ["runs"], {
        runStatuses: ["preparing", "starting", "running", "waiting"],
      });
      for (const activeRun of activeRuns) {
        if (activeRun.providerThreadId !== null) {
          providerThreadIds.add(activeRun.providerThreadId);
        }
      }
    }
    if (providerThreadIds.size === 0) return [];
    const { providerThreads } = yield* projections.getThreadRecords(threadId, ["providerThreads"], {
      providerThreadIds: [...providerThreadIds],
    });
    return providerThreads.filter((candidate) => candidate.lastRunOrdinal !== null);
  });

  const firstRunPrompt = Effect.fnUntraced(function* (
    threadId: ThreadId,
    run: Pick<OrchestrationV2Run, "id" | "userMessageId">,
  ) {
    const { turnItems: byMessage } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
      firstUserMessageItemForMessageId: run.userMessageId,
    });
    if (
      byMessage.some(
        (item) =>
          item.type === "user_message" &&
          (item.inputIntent === "turn_start" || item.inputIntent === "queued_turn"),
      )
    ) {
      return byMessage;
    }
    const firstRunPromptRows = yield* sql<{ readonly payload_json: string }>`
      SELECT payload_json
      FROM orchestration_v2_projection_turn_items
        INDEXED BY orchestration_v2_projection_turn_items_fold_run_idx
      WHERE inline_work_output >= 0
        AND run_id = ${run.id}
        AND thread_id = ${threadId}
        AND type = 'user_message'
        AND json_extract(payload_json, '$.inputIntent') IN ('turn_start', 'queued_turn')
      ORDER BY ordinal ASC, turn_item_id ASC
      LIMIT 1
    `;
    return firstRunPromptRows[0] === undefined
      ? []
      : [yield* decodeTurnItem(firstRunPromptRows[0].payload_json)];
  });

  const isScheduledTurn = Effect.fnUntraced(function* (
    threadId: ThreadId,
    runOrdinal: number | null,
  ) {
    if (runOrdinal === null) return false;
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], { runOrdinal });
    const run = runs[0];
    if (run === undefined) return false;
    const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
      messageRunIds: [run.id],
    });
    if (messages.some(isPersonMessage)) return false;
    const starter = messages.find((message) => message.id === run.userMessageId);
    if (messages.length <= 1) return starter?.scheduledTaskId !== undefined;
    if (!messages.some((message) => message.scheduledTaskId !== undefined)) return false;
    const promptItems = yield* firstRunPrompt(threadId, run);
    if (promptItems.length > 0) return scheduledRunTaskId(run, promptItems) !== undefined;
    return starter?.scheduledTaskId !== undefined;
  });

  // Untraced: runs inside the enclosing EventSink write span on the active transaction connection.
  const prepare: StoredEventsCommitHook["prepare"] = Effect.fnUntraced(function* (
    storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>,
  ) {
    const nestedTransaction = Option.match(yield* Effect.serviceOption(sql.transactionService), {
      onNone: () => false,
      onSome: ([, depth]) => depth > 0,
    });
    const records: Array<PublicAgentSessionRecord> = [];
    for (const { event } of storedEvents) {
      if (!isHandledEvent(event)) continue;
      const providerThreads = yield* affectedProviderThreads(event).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Failed to find the provider thread of a message", {
            threadId: event.threadId,
            error: String(error),
          }).pipe(Effect.as([])),
        ),
      );
      for (const providerThread of providerThreads) {
        const agent = DRIVER_TO_AGENT[providerThread.driver];
        const sessionId = providerThread.nativeThreadRef?.nativeId;
        if (agent === undefined || providerThread.ownerNodeId !== null || sessionId == null) {
          continue;
        }
        const threadId = providerThread.appThreadId ?? event.threadId;
        const originRunOrdinal = providerThread.firstRunOrdinal ?? providerThread.lastRunOrdinal;
        const resolved = yield* Effect.gen(function* () {
          if (originRunOrdinal === null) {
            const { thread } = yield* projections.getThreadRecords(threadId, []);
            return isProviderNativeSubagentThread(thread)
              ? undefined
              : { scheduledFresh: false, runId: undefined };
          }
          const { thread, runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
            runOrdinal: originRunOrdinal,
          });
          if (isProviderNativeSubagentThread(thread)) {
            return undefined;
          }
          const run = runs[0];
          if (run === undefined) {
            return undefined;
          }
          if (run.freshContext !== true) {
            return { scheduledFresh: false, runId: undefined };
          }
          const scheduledFresh =
            scheduledRunTaskId(run, yield* firstRunPrompt(threadId, run)) !== undefined;
          return {
            scheduledFresh,
            runId: scheduledFresh ? run.id : undefined,
          };
        }).pipe(
          Effect.flatMap((resolved) =>
            resolved === undefined
              ? Effect.undefined
              : Effect.map(
                  isScheduledTurn(threadId, providerThread.lastRunOrdinal),
                  (scheduledTurn) => ({
                    ...resolved,
                    scheduledTurn,
                  }),
                ),
          ),
          Effect.catch((error) =>
            Effect.logWarning("Failed to prepare public agent session file", {
              threadId,
              driver: providerThread.driver,
              error: String(error),
            }).pipe(Effect.as(undefined)),
          ),
        );
        if (resolved === undefined) {
          continue;
        }
        records.push({
          agent,
          sessionId,
          threadId,
          ...resolved,
          ...(nestedTransaction ? { verifyEventId: event.id } : {}),
        });
      }
    }
    if (records.length === 0) return Effect.void;
    return Effect.suspend(() => {
      const releaseQueued = quiescence.enqueue();
      return Queue.offer(queue, { records, releaseQueued }).pipe(
        Effect.tap((offered) => (offered ? Effect.void : Effect.sync(releaseQueued))),
        Effect.asVoid,
      );
    });
  });

  const settled = Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    const offered = yield* Queue.offer(queue, {
      records: [],
      releaseQueued: () => Deferred.doneUnsafe(reached, Effect.void),
    });
    if (offered) yield* Deferred.await(reached);
  });

  return {
    settled,
    handles: isHandledEvent,
    prepare,
  } satisfies StoredEventsCommitHook;
});
