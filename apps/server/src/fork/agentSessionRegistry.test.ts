import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProviderThreadId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import * as ServerConfig from "../config.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import * as OrchestrationCommandReceipts from "../persistence/OrchestrationCommandReceipts.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  makeProviderThread,
  makeRun,
  makeThread,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";

const decodeUnknownJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const makeRegistryTestLayer = (baseDir: string) =>
  RuntimeLayer.layerEventSink.pipe(
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
  );

const makeSessionProviderThread = (
  threadId: ThreadId,
  id: string,
  driverName: string,
  sessionId: string,
  now: DateTime.Utc,
  options?: {
    readonly firstRunOrdinal?: number | null;
    readonly lastRunOrdinal?: number | null;
    readonly ownerNodeId?: NodeId | null;
  },
) => {
  const driver = ProviderDriverKind.make(driverName);
  const firstRunOrdinal = options?.firstRunOrdinal ?? null;
  const lastRunOrdinal =
    options !== undefined && "lastRunOrdinal" in options
      ? (options.lastRunOrdinal ?? null)
      : firstRunOrdinal;
  return makeProviderThread(threadId, ProviderThreadId.make(id), now, {
    driver,
    providerInstanceId: ProviderInstanceId.make(driverName),
    ownerNodeId: options?.ownerNodeId ?? null,
    nativeThreadRef: { driver, nativeId: sessionId, strength: "strong" },
    firstRunOrdinal,
    lastRunOrdinal,
  });
};

const expectPublishedSession = Effect.fnUntraced(function* (input: {
  readonly baseDir: string;
  readonly agent: string;
  readonly sessionId: string;
  readonly threadId: ThreadId;
  readonly scheduledFresh: boolean;
  readonly scheduledTurn?: true;
  readonly runId?: RunId;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const hash = Hex.encode(
    yield* digest.digest(Digest.sha256, new TextEncoder().encode(input.sessionId)),
  );
  const parsed = yield* decodeUnknownJson(
    yield* fs.readFileString(
      path.join(input.baseDir, "public", "sessions", `${input.agent}-${hash}.json`),
    ),
  );
  assert.deepStrictEqual(parsed, {
    v: 1,
    sessionId: input.sessionId,
    threadId: input.threadId,
    scheduledFresh: input.scheduledFresh,
    ...(input.scheduledTurn === undefined ? {} : { scheduledTurn: input.scheduledTurn }),
    ...(input.runId === undefined ? {} : { runId: input.runId }),
  });
});

const makeUserMessageItem = (
  now: DateTime.Utc,
  input: {
    readonly id: string;
    readonly threadId: ThreadId;
    readonly runId: RunId | null;
    readonly ordinal: number;
    readonly messageId: MessageId;
    readonly scheduledTaskId?: ScheduledTaskId;
  },
): Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> => ({
  id: TurnItemId.make(input.id),
  threadId: input.threadId,
  runId: input.runId,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: input.ordinal,
  type: "user_message",
  status: "completed",
  title: null,
  messageId: input.messageId,
  ...(input.scheduledTaskId === undefined ? {} : { scheduledTaskId: input.scheduledTaskId }),
  inputIntent: "turn_start",
  text: "prompt",
  attachments: [],
  createdBy: "user",
  creationSource: "web",
  startedAt: now,
  completedAt: now,
  updatedAt: now,
});

const userMessageEvent = (
  now: DateTime.Utc,
  input: {
    readonly id: string;
    readonly eventId?: string;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly scheduledTaskId?: ScheduledTaskId;
    readonly delegatedCompletion?: {
      readonly parentRunId: RunId;
      readonly generation: number;
      readonly taskIds: ReadonlyArray<NodeId>;
    };
  },
): Extract<OrchestrationV2DomainEvent, { readonly type: "message.updated" }> => ({
  id: EventId.make(input.eventId ?? `evt-${input.id}`),
  type: "message.updated",
  threadId: input.threadId,
  occurredAt: now,
  payload: {
    id: MessageId.make(input.id),
    threadId: input.threadId,
    runId: input.runId,
    nodeId: null,
    role: "user",
    text: "prompt",
    attachments: [],
    streaming: false,
    createdBy: "user",
    creationSource: "web",
    ...(input.scheduledTaskId === undefined ? {} : { scheduledTaskId: input.scheduledTaskId }),
    ...(input.delegatedCompletion === undefined
      ? {}
      : { delegatedCompletion: input.delegatedCompletion }),
    createdAt: now,
    updatedAt: now,
  },
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("agentSessionRegistry", (it) => {
  it.effect(
    "publishes top-level and delegated sessions, skips provider-native subagents, and respects scheduledFresh",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const now = yield* DateTime.now;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-sessions-" });

        const topThreadId = ThreadId.make("thread-top");
        const delegatedThreadId = ThreadId.make("thread-delegated");
        const nativeSubagentThreadId = ThreadId.make("thread-codex-native-sub");
        const scheduledRunId = RunId.make("run-sched");
        const clearRunId = RunId.make("run-clear");
        const fallbackSchedRunId = RunId.make("run-sched-fallback");
        const reorderedFreshRunId = RunId.make("run-fresh-reordered");
        const scheduledMsgId = MessageId.make("msg-sched");
        const clearMsgId = MessageId.make("msg-clear");
        const fallbackMsgId = MessageId.make("msg-sched-fallback");
        const reorderedOrigMsgId = MessageId.make("msg-reordered-orig");
        const reorderedLaterMsgId = MessageId.make("msg-reordered-later");

        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;

          const topThread = makeThread(topThreadId, now);
          const delegatedThread = makeThread(delegatedThreadId, now, {
            creationSource: "mcp",
            lineage: {
              ...topThread.lineage,
              parentThreadId: topThreadId,
              relationshipToParent: "subagent",
            },
          });
          const nativeSubagentThread = makeThread(nativeSubagentThreadId, now, {
            creationSource: "provider",
            lineage: {
              ...topThread.lineage,
              parentThreadId: topThreadId,
              relationshipToParent: "subagent",
            },
          });

          const scheduledRun = makeRun(topThreadId, scheduledRunId, now, {
            ordinal: 1,
            userMessageId: scheduledMsgId,
            freshContext: true,
          });
          const clearRun = makeRun(topThreadId, clearRunId, now, {
            ordinal: 2,
            userMessageId: clearMsgId,
            freshContext: true,
          });
          const fallbackSchedRun = makeRun(topThreadId, fallbackSchedRunId, now, {
            ordinal: 3,
            userMessageId: fallbackMsgId,
            freshContext: true,
          });
          const reorderedFreshRun = makeRun(topThreadId, reorderedFreshRunId, now, {
            ordinal: 4,
            userMessageId: reorderedLaterMsgId,
            freshContext: true,
          });

          yield* sink.write({
            events: [
              threadCreatedEvent("evt-top", topThread, now),
              threadCreatedEvent("evt-delegated", delegatedThread, now),
              threadCreatedEvent("evt-native-sub", nativeSubagentThread, now),
              runEvent("evt-run-sched", "run.created", scheduledRun, now),
              runEvent("evt-run-clear", "run.created", clearRun, now),
              runEvent("evt-run-fallback", "run.created", fallbackSchedRun, now),
              runEvent("evt-run-reordered", "run.created", reorderedFreshRun, now),
              turnItemUpdatedEvent(
                "evt-item-sched",
                makeUserMessageItem(now, {
                  id: "item-sched",
                  threadId: topThreadId,
                  runId: scheduledRunId,
                  ordinal: 1,
                  messageId: scheduledMsgId,
                  scheduledTaskId: ScheduledTaskId.make("sched-1"),
                }),
                now,
              ),
              turnItemUpdatedEvent(
                "evt-item-clear",
                makeUserMessageItem(now, {
                  id: "item-clear",
                  threadId: topThreadId,
                  runId: clearRunId,
                  ordinal: 2,
                  messageId: clearMsgId,
                }),
                now,
              ),
              turnItemUpdatedEvent(
                "evt-item-fallback",
                makeUserMessageItem(now, {
                  id: "item-fallback",
                  threadId: topThreadId,
                  runId: null,
                  ordinal: 3,
                  messageId: fallbackMsgId,
                  scheduledTaskId: ScheduledTaskId.make("sched-2"),
                }),
                now,
              ),
              turnItemUpdatedEvent(
                "evt-item-reordered-orig",
                makeUserMessageItem(now, {
                  id: "item-reordered-orig",
                  threadId: topThreadId,
                  runId: reorderedFreshRunId,
                  ordinal: 4,
                  messageId: reorderedOrigMsgId,
                }),
                now,
              ),
              turnItemUpdatedEvent(
                "evt-item-reordered-later",
                {
                  ...makeUserMessageItem(now, {
                    id: "item-reordered-later",
                    threadId: topThreadId,
                    runId: reorderedFreshRunId,
                    ordinal: 5,
                    messageId: reorderedLaterMsgId,
                    scheduledTaskId: ScheduledTaskId.make("sched-3"),
                  }),
                  inputIntent: "queued_turn",
                },
                now,
              ),
            ],
          });

          const writeProviderThread = (
            eventId: string,
            id: string,
            driverName: string,
            sessionId: string,
            threadId: ThreadId,
            lastRunOrdinal: number | null,
            ownerNodeId: NodeId | null = null,
          ) =>
            sink.write({
              events: [
                providerThreadUpdatedEvent(
                  eventId,
                  makeSessionProviderThread(threadId, id, driverName, sessionId, now, {
                    firstRunOrdinal: lastRunOrdinal,
                    ownerNodeId,
                  }),
                  now,
                ),
              ],
            });

          yield* writeProviderThread(
            "evt-pt-1",
            "pt-claude",
            "claudeAgent",
            "claude-sid-1",
            topThreadId,
            1,
          );
          yield* writeProviderThread(
            "evt-pt-2",
            "pt-claude",
            "claudeAgent",
            "claude-sid-2",
            topThreadId,
            2,
          );
          yield* writeProviderThread(
            "evt-pt-3",
            "pt-codex",
            "codex",
            "codex-sid-1",
            delegatedThreadId,
            null,
          );
          yield* writeProviderThread(
            "evt-pt-4",
            "pt-agy",
            "antigravity",
            "agy-sid-1",
            topThreadId,
            3,
          );
          yield* writeProviderThread(
            "evt-pt-8",
            "pt-claude",
            "claudeAgent",
            "claude-sid-reordered",
            topThreadId,
            4,
          );
          yield* writeProviderThread("evt-pt-5", "pt-pi", "pi", "pi-sid-1", topThreadId, 1);
          yield* writeProviderThread(
            "evt-pt-6",
            "pt-owner",
            "claudeAgent",
            "owner-sid-1",
            topThreadId,
            1,
            NodeId.make("node-1"),
          );
          yield* writeProviderThread(
            "evt-pt-7",
            "pt-codex-sub",
            "codex",
            "codex-native-sub-sid",
            nativeSubagentThreadId,
            null,
            null,
          );
        }).pipe(Effect.provide(makeRegistryTestLayer(baseDir)));

        const sessionsDir = path.join(baseDir, "public", "sessions");
        const files = yield* fs.readDirectory(sessionsDir);
        assert.strictEqual(files.length, 5);

        for (const [agent, sessionId, threadId, scheduledFresh, runId] of [
          ["claude", "claude-sid-1", topThreadId, true, scheduledRunId],
          ["claude", "claude-sid-2", topThreadId, false, undefined],
          ["codex", "codex-sid-1", delegatedThreadId, false, undefined],
          ["agy", "agy-sid-1", topThreadId, true, fallbackSchedRunId],
          ["claude", "claude-sid-reordered", topThreadId, false, undefined],
        ] as const) {
          yield* expectPublishedSession({
            baseDir,
            agent,
            sessionId,
            threadId,
            scheduledFresh,
            ...(runId === undefined ? {} : { runId }),
          });
        }
      }),
  );

  it.effect(
    "skips missing runs, rolled-back provider batches, and duplicate commitCommand replays",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const now = yield* DateTime.now;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-sessions-tx-" });

        const threadA = ThreadId.make("thread-a");
        const threadB = ThreadId.make("thread-b");

        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const sql = yield* SqlClient.SqlClient;

          yield* sink.write({
            events: [
              threadCreatedEvent("evt-ta", makeThread(threadA, now), now),
              threadCreatedEvent("evt-tb", makeThread(threadB, now), now),
            ],
          });

          const missingRunPt = makeSessionProviderThread(
            threadA,
            "pt-missing-run",
            "codex",
            "sid-missing-run",
            now,
            { firstRunOrdinal: 99 },
          );
          yield* sink.write({
            events: [providerThreadUpdatedEvent("evt-missing-run", missingRunPt, now)],
          });

          const rolledBackPt = makeSessionProviderThread(
            threadA,
            "pt-rollback",
            "codex",
            "sid-rollback",
            now,
          );
          const rollbackExit = yield* Effect.exit(
            sink.withProviderBatch(
              Effect.gen(function* () {
                yield* sink.write({
                  events: [providerThreadUpdatedEvent("evt-rb", rolledBackPt, now)],
                });
                return yield* Effect.fail("abort-batch");
              }),
            ),
          );
          assert.isTrue(Exit.isFailure(rollbackExit));

          const cmdId = CommandId.make("cmd-dup-1");
          const initialPt = makeSessionProviderThread(
            threadA,
            "pt-dup",
            "codex",
            "sid-shared",
            now,
          );
          const newerPt = makeSessionProviderThread(
            threadB,
            "pt-dup-2",
            "codex",
            "sid-shared",
            now,
          );

          const first = yield* sink.commitCommand({
            commandId: cmdId,
            threadId: threadA,
            commandType: "thread.test",
            acceptedAt: now,
            events: [providerThreadUpdatedEvent("evt-dup-1", initialPt, now)],
            effects: [],
          });
          assert.isTrue(first.committed);

          yield* sink.write({
            events: [providerThreadUpdatedEvent("evt-newer", newerPt, now)],
          });

          const duplicate = yield* sink.commitCommand({
            commandId: cmdId,
            threadId: threadA,
            commandType: "thread.test",
            acceptedAt: now,
            events: [providerThreadUpdatedEvent("evt-dup-replay", initialPt, now)],
            effects: [],
          });
          assert.isFalse(duplicate.committed);

          const rows = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM orchestration_v2_projection_threads
          `;
          assert.strictEqual(rows[0]?.count, 2);
        }).pipe(Effect.provide(makeRegistryTestLayer(baseDir)));

        const sessionsDir = path.join(baseDir, "public", "sessions");
        const files = yield* fs.readDirectory(sessionsDir);
        assert.strictEqual(files.length, 1);

        yield* expectPublishedSession({
          baseDir,
          agent: "codex",
          sessionId: "sid-shared",
          threadId: threadB,
          scheduledFresh: false,
        });
      }),
  );

  it.effect(
    "serializes concurrent session file writes without blocking publishLane and tracks quiescence",
    () =>
      Effect.gen(function* () {
        const baseFs = yield* FileSystem.FileSystem;
        const now = yield* DateTime.now;
        const baseDir = yield* baseFs.makeTempDirectoryScoped({ prefix: "t3-agent-sessions-ord-" });
        const quiescence = Quiescence.makeController();
        const firstRenameReached = yield* Deferred.make<void>();
        const releaseFirstRename = yield* Deferred.make<void>();
        let renameCount = 0;
        let busyDuringFirstRename = 0;

        const gatedFs = FileSystem.makeNoop({
          ...baseFs,
          rename: (oldPath, newPath) =>
            Effect.gen(function* () {
              if (newPath.endsWith(".json")) {
                renameCount += 1;
                if (renameCount === 1) {
                  busyDuringFirstRename = quiescence.snapshot().busy;
                  yield* Deferred.succeed(firstRenameReached, undefined);
                  yield* Deferred.await(releaseFirstRename);
                }
              }
              return yield* baseFs.rename(oldPath, newPath);
            }),
        });

        const threadA = ThreadId.make("thread-race-a");
        const threadB = ThreadId.make("thread-race-b");
        const threadC = ThreadId.make("thread-race-c");
        const makePt = (id: string, threadId: ThreadId) =>
          makeSessionProviderThread(threadId, id, "codex", "sid-ordered", now);

        const gatedLayer = RuntimeLayer.layerEventSink.pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
          Layer.provide(Layer.succeed(FileSystem.FileSystem, gatedFs)),
          Layer.provide(Layer.succeed(Quiescence.Quiescence, quiescence.tracker)),
        );

        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          yield* sink.write({
            events: [
              threadCreatedEvent("evt-ra", makeThread(threadA, now), now),
              threadCreatedEvent("evt-rb", makeThread(threadB, now), now),
            ],
          });

          yield* sink.write({
            events: [providerThreadUpdatedEvent("evt-pt-ra", makePt("pt-ra", threadA), now)],
          });
          yield* Deferred.await(firstRenameReached);
          assert.isAbove(busyDuringFirstRename, 0);

          // Subsequent commits must not block on the stalled registry file write.
          yield* sink.write({
            events: [threadCreatedEvent("evt-rc", makeThread(threadC, now), now)],
          });
          yield* sink.write({
            events: [providerThreadUpdatedEvent("evt-pt-rb", makePt("pt-rb", threadB), now)],
          });
          assert.strictEqual(renameCount, 1);

          const settled = yield* Effect.forkChild(sink.commitHookSettled);
          yield* Effect.yieldNow;
          assert.isUndefined(settled.pollUnsafe());
          yield* Deferred.succeed(releaseFirstRename, undefined);
          yield* Fiber.join(settled);
          assert.strictEqual(renameCount, 2);
        }).pipe(Effect.provide(gatedLayer));

        assert.isTrue(quiescence.isIdle());

        yield* expectPublishedSession({
          baseDir,
          agent: "codex",
          sessionId: "sid-ordered",
          threadId: threadB,
          scheduledFresh: false,
        });
      }),
  );

  it.effect(
    "preserves scheduledFresh across follow-up runs and checks outer transaction commit before publishing",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const now = yield* DateTime.now;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-sessions-reuse-" });
        const threadId = ThreadId.make("thread-reuse");
        const schedRunId = RunId.make("run-sched-1");
        const followUpRunId = RunId.make("run-followup-2");
        const schedMsgId = MessageId.make("msg-sched-1");
        const steerMsgId = MessageId.make("msg-steer-1");
        const followUpMsgId = MessageId.make("msg-followup-2");

        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const sql = yield* SqlClient.SqlClient;

          yield* sink.write({
            events: [
              threadCreatedEvent("evt-reuse-thread", makeThread(threadId, now), now),
              runEvent(
                "evt-reuse-run-1",
                "run.created",
                makeRun(threadId, schedRunId, now, {
                  ordinal: 1,
                  userMessageId: steerMsgId,
                  freshContext: true,
                }),
                now,
              ),
              turnItemUpdatedEvent(
                "evt-reuse-item-1",
                makeUserMessageItem(now, {
                  id: "item-reuse-1",
                  threadId,
                  runId: schedRunId,
                  ordinal: 1,
                  messageId: schedMsgId,
                  scheduledTaskId: ScheduledTaskId.make("sched-reuse"),
                }),
                now,
              ),
              turnItemUpdatedEvent(
                "evt-reuse-item-steer",
                {
                  ...makeUserMessageItem(now, {
                    id: "item-reuse-steer",
                    threadId,
                    runId: schedRunId,
                    ordinal: 2,
                    messageId: steerMsgId,
                  }),
                  inputIntent: "steer",
                },
                now,
              ),
              runEvent(
                "evt-reuse-run-2",
                "run.created",
                makeRun(threadId, followUpRunId, now, {
                  ordinal: 2,
                  userMessageId: followUpMsgId,
                  freshContext: false,
                }),
                now,
              ),
            ],
          });

          const reusedPt = makeSessionProviderThread(
            threadId,
            "pt-reuse",
            "claudeAgent",
            "sid-reused-sched",
            now,
            { firstRunOrdinal: 1, lastRunOrdinal: 2 },
          );
          yield* sink.write({
            events: [providerThreadUpdatedEvent("evt-pt-reuse", reusedPt, now)],
          });

          // Outer transaction rollback outside withProviderBatch must not publish a file.
          const rolledBackPt = makeSessionProviderThread(
            threadId,
            "pt-outer-rb",
            "claudeAgent",
            "sid-outer-rollback",
            now,
          );
          const rbExit = yield* Effect.exit(
            sql.withTransaction(
              Effect.gen(function* () {
                yield* sink.write({
                  events: [providerThreadUpdatedEvent("evt-pt-outer-rb", rolledBackPt, now)],
                });
                return yield* Effect.fail("outer-rollback");
              }),
            ),
          );
          assert.isTrue(Exit.isFailure(rbExit));

          // Outer transaction commit outside withProviderBatch still publishes after commit.
          const committedPt = makeSessionProviderThread(
            threadId,
            "pt-outer-ok",
            "claudeAgent",
            "sid-outer-commit",
            now,
          );
          yield* sql.withTransaction(
            sink.write({
              events: [providerThreadUpdatedEvent("evt-pt-outer-ok", committedPt, now)],
            }),
          );
        }).pipe(Effect.provide(makeRegistryTestLayer(baseDir)));

        const sessionsDir = path.join(baseDir, "public", "sessions");
        const files = yield* fs.readDirectory(sessionsDir);
        assert.strictEqual(files.length, 2);

        for (const [sessionId, scheduledFresh, runId] of [
          ["sid-reused-sched", true, schedRunId],
          ["sid-outer-commit", false, undefined],
        ] as const) {
          yield* expectPublishedSession({
            baseDir,
            agent: "claude",
            sessionId,
            threadId,
            scheduledFresh,
            ...(runId === undefined ? {} : { runId }),
          });
        }
      }),
  );

  it.effect("marks scheduledTurn only while no person has written in the scheduled turn", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-watch");
      const scheduledTaskId = ScheduledTaskId.make("sched-watch");
      const personFirst = RunId.make("run-1");
      const scheduled = RunId.make("run-2");
      const personLater = RunId.make("run-3");
      const delegatedWake = RunId.make("run-4");
      const queuedOtherProvider = RunId.make("run-5");
      const restartedScheduled = RunId.make("run-6");
      const restartedDelegatedWake = RunId.make("run-7");
      const restartedWithQueuedTurnItem = RunId.make("run-8");

      // Closing the layer drains the file writes, so each case replays the thread from the start.
      const expectTurn = Effect.fnUntraced(function* (
        scheduledTurn: boolean,
        events: ReadonlyArray<OrchestrationV2DomainEvent>,
      ) {
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-sessions-turn-" });
        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          yield* sink.write({
            events: [
              threadCreatedEvent("evt-watch-thread", makeThread(threadId, now), now),
              runEvent(
                `evt-${personFirst}`,
                "run.created",
                makeRun(threadId, personFirst, now, {
                  ordinal: 1,
                  userMessageId: MessageId.make(`msg-${personFirst}`),
                  providerThreadId: ProviderThreadId.make("pt-watch"),
                }),
                now,
              ),
              runEvent(
                `evt-${scheduled}`,
                "run.created",
                makeRun(threadId, scheduled, now, {
                  ordinal: 2,
                  status: "running",
                  userMessageId: MessageId.make(`msg-${scheduled}`),
                  providerThreadId: ProviderThreadId.make("pt-watch"),
                }),
                now,
              ),
              runEvent(
                `evt-${personLater}`,
                "run.created",
                makeRun(threadId, personLater, now, {
                  ordinal: 3,
                  status: "queued",
                  userMessageId: MessageId.make(`msg-${personLater}`),
                  providerThreadId: ProviderThreadId.make("pt-watch"),
                }),
                now,
              ),
              runEvent(
                `evt-${delegatedWake}`,
                "run.created",
                makeRun(threadId, delegatedWake, now, {
                  ordinal: 4,
                  userMessageId: MessageId.make(`msg-${delegatedWake}`),
                  providerThreadId: ProviderThreadId.make("pt-watch"),
                }),
                now,
              ),
              runEvent(
                `evt-${queuedOtherProvider}`,
                "run.created",
                makeRun(threadId, queuedOtherProvider, now, {
                  ordinal: 5,
                  status: "queued",
                  userMessageId: MessageId.make("msg-steer"),
                  providerThreadId: ProviderThreadId.make("pt-other"),
                }),
                now,
              ),
              runEvent(
                `evt-${restartedScheduled}`,
                "run.created",
                makeRun(threadId, restartedScheduled, now, {
                  ordinal: 6,
                  userMessageId: MessageId.make("msg-run-6-restart"),
                  providerThreadId: ProviderThreadId.make("pt-watch"),
                }),
                now,
              ),
              runEvent(
                `evt-${restartedDelegatedWake}`,
                "run.created",
                makeRun(threadId, restartedDelegatedWake, now, {
                  ordinal: 7,
                  userMessageId: MessageId.make("msg-run-7-sched-restart"),
                  providerThreadId: ProviderThreadId.make("pt-watch"),
                }),
                now,
              ),
              runEvent(
                `evt-${restartedWithQueuedTurnItem}`,
                "run.created",
                makeRun(threadId, restartedWithQueuedTurnItem, now, {
                  ordinal: 8,
                  userMessageId: MessageId.make("msg-run-8-later"),
                  providerThreadId: ProviderThreadId.make("pt-watch"),
                }),
                now,
              ),
              userMessageEvent(now, { id: "msg-run-1", threadId, runId: personFirst }),
              userMessageEvent(now, {
                id: "msg-run-2",
                threadId,
                runId: scheduled,
                scheduledTaskId,
              }),
              userMessageEvent(now, {
                id: "msg-run-4",
                threadId,
                runId: delegatedWake,
                delegatedCompletion: {
                  parentRunId: personFirst,
                  generation: 1,
                  taskIds: [NodeId.make("node-1")],
                },
              }),
              userMessageEvent(now, {
                id: "msg-run-6-orig",
                threadId,
                runId: restartedScheduled,
                scheduledTaskId,
              }),
              userMessageEvent(now, {
                id: "msg-run-6-restart",
                threadId,
                runId: restartedScheduled,
                delegatedCompletion: {
                  parentRunId: personFirst,
                  generation: 1,
                  taskIds: [NodeId.make("node-2")],
                },
              }),
              turnItemUpdatedEvent(
                "evt-item-run-6-orig",
                makeUserMessageItem(now, {
                  id: "item-run-6-orig",
                  threadId,
                  runId: restartedScheduled,
                  ordinal: 60,
                  messageId: MessageId.make("msg-run-6-orig"),
                  scheduledTaskId,
                }),
                now,
              ),
              turnItemUpdatedEvent(
                "evt-item-run-6-restart",
                {
                  ...makeUserMessageItem(now, {
                    id: "item-run-6-restart",
                    threadId,
                    runId: restartedScheduled,
                    ordinal: 61,
                    messageId: MessageId.make("msg-run-6-restart"),
                  }),
                  inputIntent: "steer",
                },
                now,
              ),
              userMessageEvent(now, {
                id: "msg-run-7-wake",
                threadId,
                runId: restartedDelegatedWake,
                delegatedCompletion: {
                  parentRunId: personFirst,
                  generation: 2,
                  taskIds: [NodeId.make("node-3")],
                },
              }),
              userMessageEvent(now, {
                id: "msg-run-7-sched-restart",
                threadId,
                runId: restartedDelegatedWake,
                scheduledTaskId,
              }),
              turnItemUpdatedEvent(
                "evt-item-run-7-sched-restart",
                {
                  ...makeUserMessageItem(now, {
                    id: "item-run-7-sched-restart",
                    threadId,
                    runId: restartedDelegatedWake,
                    ordinal: 71,
                    messageId: MessageId.make("msg-run-7-sched-restart"),
                    scheduledTaskId,
                  }),
                  inputIntent: "promoted_queued_to_steer",
                },
                now,
              ),
              userMessageEvent(now, {
                id: "msg-run-8-orig",
                threadId,
                runId: restartedWithQueuedTurnItem,
                scheduledTaskId,
              }),
              userMessageEvent(now, {
                id: "msg-run-8-later",
                threadId,
                runId: restartedWithQueuedTurnItem,
                delegatedCompletion: {
                  parentRunId: personFirst,
                  generation: 3,
                  taskIds: [NodeId.make("node-4")],
                },
              }),
              turnItemUpdatedEvent(
                "evt-item-run-8-orig",
                makeUserMessageItem(now, {
                  id: "item-run-8-orig",
                  threadId,
                  runId: restartedWithQueuedTurnItem,
                  ordinal: 80,
                  messageId: MessageId.make("msg-run-8-orig"),
                  scheduledTaskId,
                }),
                now,
              ),
              turnItemUpdatedEvent(
                "evt-item-run-8-later",
                {
                  ...makeUserMessageItem(now, {
                    id: "item-run-8-later",
                    threadId,
                    runId: restartedWithQueuedTurnItem,
                    ordinal: 81,
                    messageId: MessageId.make("msg-run-8-later"),
                  }),
                  inputIntent: "queued_turn",
                },
                now,
              ),
            ],
          });
          for (const event of events) yield* sink.write({ events: [event] });
        }).pipe(Effect.provide(makeRegistryTestLayer(baseDir)));
        yield* expectPublishedSession({
          baseDir,
          agent: "claude",
          sessionId: "sid-watch",
          threadId,
          scheduledFresh: false,
          ...(scheduledTurn ? { scheduledTurn } : {}),
        });
      });
      const startTurn = (ordinal: number) =>
        providerThreadUpdatedEvent(
          `evt-start-${ordinal}`,
          makeSessionProviderThread(threadId, "pt-watch", "claudeAgent", "sid-watch", now, {
            firstRunOrdinal: 1,
            lastRunOrdinal: ordinal,
          }),
          now,
        );
      const personWrites = (id: string, runId: RunId, eventId?: string) =>
        userMessageEvent(now, {
          id,
          threadId,
          runId,
          ...(eventId === undefined ? {} : { eventId }),
        });
      const queued = personWrites("msg-run-3", personLater);
      const steer = personWrites("msg-steer", scheduled);
      const declinedSteerSameProvider = personWrites(
        "msg-steer",
        personLater,
        "evt-steer-declined-same",
      );
      const declinedSteerOtherProvider = personWrites(
        "msg-steer",
        queuedOtherProvider,
        "evt-steer-declined-other",
      );
      const scheduledSteerOnDelegatedWake = userMessageEvent(now, {
        id: "msg-sched-steer",
        threadId,
        runId: delegatedWake,
        scheduledTaskId,
      });

      yield* expectTurn(false, [startTurn(1)]);
      yield* expectTurn(true, [startTurn(1), startTurn(2)]);
      yield* expectTurn(true, [startTurn(2), queued]);
      yield* expectTurn(false, [startTurn(2), steer]);
      yield* expectTurn(true, [startTurn(2), steer, declinedSteerSameProvider]);
      yield* expectTurn(true, [startTurn(2), steer, declinedSteerOtherProvider]);
      yield* expectTurn(false, [startTurn(2), queued, startTurn(3)]);
      yield* expectTurn(false, [scheduledSteerOnDelegatedWake, startTurn(4)]);
      yield* expectTurn(true, [startTurn(6)]);
      yield* expectTurn(false, [startTurn(7)]);
      yield* expectTurn(true, [startTurn(8)]);
    }),
  );

  it.effect(
    "publishes all batch events before commit hooks and delivers progress-eligible events to commit hooks",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-hook-order");
        const order: Array<string> = [];
        const hookEvents: Array<string> = [];
        const pausePub = yield* Deferred.make<void>();
        const releasePub = yield* Deferred.make<void>();
        let gateNextPublish = false;

        const observedEventStore = Layer.effect(
          EventStore.EventStoreV2,
          Effect.map(EventStore.EventStoreV2, (store) =>
            EventStore.EventStoreV2.of({
              ...store,
              publishCommitted: (events) =>
                Effect.gen(function* () {
                  for (const stored of events) {
                    if ("event" in stored) order.push(`pub:${stored.event.id}`);
                  }
                  if (gateNextPublish) {
                    gateNextPublish = false;
                    yield* Deferred.succeed(pausePub, undefined);
                    yield* Deferred.await(releasePub);
                  }
                  return yield* store.publishCommitted(events);
                }),
            }),
          ),
        ).pipe(Layer.provide(EventStore.layerFromOrchestrationEventStore));

        const observedOutbox = Layer.effect(
          EffectOutbox.EffectOutboxV2,
          Effect.map(EffectOutbox.EffectOutboxV2, (outbox) =>
            EffectOutbox.EffectOutboxV2.of({
              ...outbox,
              notifyAvailable: (lanes, count) =>
                Effect.sync(() => {
                  order.push("notify");
                }).pipe(Effect.andThen(outbox.notifyAvailable(lanes, count))),
            }),
          ),
        ).pipe(Layer.provide(EffectOutbox.layer));

        const rawStores = Layer.mergeAll(
          OrchestrationEventStore.layer,
          OrchestrationCommandReceipts.layer,
          ProjectStore.layer,
          observedOutbox,
          TurnItemPositionStore.layer,
          ThreadViewers.layer,
          ProjectionStore.layer,
        );
        const derivedStores = Layer.mergeAll(
          observedEventStore,
          CommandReceiptStore.layerFromApplicationReceipts,
        ).pipe(
          Layer.provide(
            Layer.mergeAll(OrchestrationEventStore.layer, OrchestrationCommandReceipts.layer),
          ),
        );
        const allStores = Layer.mergeAll(rawStores, derivedStores);
        const hookLayer = EventSink.layerFromStoresWithCommitHook(
          Effect.succeed({
            settled: Effect.sync(() => {
              order.push("settled");
            }),
            prepare: (storedEvents) =>
              Effect.succeed(
                Effect.sync(() => {
                  for (const { event } of storedEvents) {
                    order.push(`hook:${event.id}`);
                    hookEvents.push(event.type);
                  }
                }),
              ),
          }),
        ).pipe(Layer.provide(allStores), Layer.provide(SqlitePersistence.layerMemory));

        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          yield* sink.write({
            events: [threadCreatedEvent("evt-ho-thread", makeThread(threadId, now), now)],
          });
          order.length = 0;
          hookEvents.length = 0;

          const pt1 = makeSessionProviderThread(threadId, "pt-b1", "codex", "sid-b1", now);
          const pt2 = makeSessionProviderThread(threadId, "pt-b2", "codex", "sid-b2", now);

          yield* sink.withProviderBatch(
            Effect.gen(function* () {
              yield* sink.write({
                events: [providerThreadUpdatedEvent("evt-b1", pt1, now)],
              });
              yield* sink.write({
                events: [providerThreadUpdatedEvent("evt-b2", pt2, now)],
              });
            }),
          );

          assert.deepStrictEqual(order, ["pub:evt-b1", "pub:evt-b2", "hook:evt-b1", "hook:evt-b2"]);

          // Single progress-eligible message.updated must reach a commit hook that handles it.
          yield* sink.write({
            events: [
              {
                id: EventId.make("evt-msg-progress"),
                type: "message.updated",
                threadId,
                occurredAt: now,
                payload: {
                  id: MessageId.make("msg-progress-1"),
                  threadId,
                  runId: null,
                  nodeId: null,
                  role: "user",
                  text: "hello",
                  attachments: [],
                  streaming: false,
                  createdBy: "user",
                  creationSource: "web",
                  createdAt: now,
                  updatedAt: now,
                },
              },
            ],
          });
          assert.include(hookEvents, "message.updated");

          // A worker woken by notifyAvailable before publish must still wait for the commit hook in commitHookSettled.
          order.length = 0;
          gateNextPublish = true;
          const committing = yield* Effect.forkChild(
            sink.commitCommand({
              commandId: CommandId.make("cmd-hook-order"),
              threadId,
              commandType: "thread.test",
              acceptedAt: now,
              events: [providerThreadUpdatedEvent("evt-cmd-hook", pt1, now)],
              effects: [
                {
                  id: "eff-hook-order",
                  commandId: CommandId.make("cmd-hook-order"),
                  threadId,
                  request: { type: "terminal.cleanup" },
                },
              ],
            }),
          );
          yield* Deferred.await(pausePub);
          const waitingSettled = yield* Effect.forkChild(sink.commitHookSettled);
          yield* Effect.yieldNow;
          assert.isUndefined(waitingSettled.pollUnsafe());
          yield* Deferred.succeed(releasePub, undefined);
          yield* Fiber.join(committing);
          yield* Fiber.join(waitingSettled);
          assert.deepStrictEqual(order, [
            "notify",
            "pub:evt-cmd-hook",
            "hook:evt-cmd-hook",
            "settled",
          ]);
        }).pipe(Effect.provide(hookLayer));
      }),
  );

  it.effect(
    "uses bounded indexed projection queries without scanning run or turn-item history",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const now = yield* DateTime.now;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-sessions-plan-" });
        const threadId = ThreadId.make("thread-long");

        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const sql = yield* SqlClient.SqlClient;

          yield* sink.write({
            events: [threadCreatedEvent("evt-long-thread", makeThread(threadId, now), now)],
          });

          for (let ordinal = 1; ordinal <= 25; ordinal += 1) {
            const runId = RunId.make(`run-${ordinal}`);
            const messageId = MessageId.make(`msg-${ordinal}`);
            const isFreshDirect = ordinal === 24;
            const isFreshFallback = ordinal === 25;
            yield* sink.write({
              events: [
                runEvent(
                  `evt-run-${ordinal}`,
                  "run.created",
                  makeRun(threadId, runId, now, {
                    ordinal,
                    userMessageId: messageId,
                    ...(isFreshDirect || isFreshFallback ? { freshContext: true } : {}),
                  }),
                  now,
                ),
                turnItemUpdatedEvent(
                  `evt-item-${ordinal}`,
                  makeUserMessageItem(now, {
                    id: `item-${ordinal}`,
                    threadId,
                    runId: isFreshFallback ? null : runId,
                    ordinal,
                    messageId,
                    ...(isFreshDirect || isFreshFallback
                      ? { scheduledTaskId: ScheduledTaskId.make(`sched-${ordinal}`) }
                      : {}),
                  }),
                  now,
                ),
              ],
            });
          }
          yield* sql`ANALYZE`;

          const captureSelects = (eventId: string, sessionId: string, originRunOrdinal: number) => {
            const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
            const pt = makeSessionProviderThread(
              threadId,
              "pt-long",
              "claudeAgent",
              sessionId,
              now,
              { firstRunOrdinal: originRunOrdinal },
            );
            return sink.write({ events: [providerThreadUpdatedEvent(eventId, pt, now)] }).pipe(
              Effect.provideService(Statement.CurrentTransformer, (statement) => {
                statements.push(statement.compile());
                return Effect.succeed(statement);
              }),
              Effect.as(statements),
            );
          };

          const explain = (statement: string, params: ReadonlyArray<unknown>) =>
            sql
              .unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statement}`, params)
              .pipe(Effect.map((rows) => rows.map((row) => row.detail)));

          const routineStatements = yield* captureSelects("evt-pt-routine", "sid-routine", 20);
          const routineRunSelect = routineStatements.find(
            ([query]) =>
              query.includes("SELECT payload_json") &&
              query.includes("orchestration_v2_projection_runs"),
          );
          assert.isDefined(routineRunSelect);
          const routineRunPlan = yield* explain(routineRunSelect[0], routineRunSelect[1]);
          assert.isTrue(
            routineRunPlan.some((detail) =>
              /USING INDEX orchestration_v2_projection_runs_thread_ordinal_idx \(thread_id=\? AND ordinal=\?\)/.test(
                detail,
              ),
            ),
            `Expected indexed run lookup, got: ${routineRunPlan.join(" | ")}`,
          );
          assert.isFalse(
            routineStatements.some(
              ([query]) =>
                query.includes("SELECT") &&
                query.includes("orchestration_v2_projection_turn_items"),
            ),
          );

          const directStatements = yield* captureSelects("evt-pt-direct", "sid-direct", 24);
          const directItemSelect = directStatements.find(
            ([query]) =>
              query.includes("SELECT payload_json") &&
              query.includes("orchestration_v2_projection_turn_items"),
          );
          assert.isDefined(directItemSelect);
          const directItemPlan = yield* explain(directItemSelect[0], directItemSelect[1]);
          assert.isTrue(
            directItemPlan.some((detail) =>
              /USING INDEX orchestration_v2_projection_turn_items_fold_run_idx \(run_id=\?\)/.test(
                detail,
              ),
            ),
            `Expected indexed run-ordinal lookup, got: ${directItemPlan.join(" | ")}`,
          );

          // A fresh-context run whose userMessageId was replaced by a steer falls back to a LIMIT 1 run-ordinal lookup.
          const steeredRunId = RunId.make("run-26");
          const steeredOrigMsgId = MessageId.make("msg-26-orig");
          const steeredLatestMsgId = MessageId.make("msg-26-steer");
          yield* sink.write({
            events: [
              runEvent(
                "evt-run-26",
                "run.created",
                makeRun(threadId, steeredRunId, now, {
                  ordinal: 26,
                  userMessageId: steeredLatestMsgId,
                  freshContext: true,
                }),
                now,
              ),
              turnItemUpdatedEvent(
                "evt-item-26-orig",
                makeUserMessageItem(now, {
                  id: "item-26-orig",
                  threadId,
                  runId: steeredRunId,
                  ordinal: 26,
                  messageId: steeredOrigMsgId,
                  scheduledTaskId: ScheduledTaskId.make("sched-26"),
                }),
                now,
              ),
              ...Array.from({ length: 10 }, (_, idx) =>
                turnItemUpdatedEvent(
                  `evt-item-26-steer-${idx}`,
                  {
                    ...makeUserMessageItem(now, {
                      id: `item-26-steer-${idx}`,
                      threadId,
                      runId: steeredRunId,
                      ordinal: 27 + idx,
                      messageId: idx === 9 ? steeredLatestMsgId : MessageId.make(`msg-26-s-${idx}`),
                    }),
                    inputIntent: "steer",
                  },
                  now,
                ),
              ),
            ],
          });
          yield* sql`ANALYZE`;
          const steeredStatements = yield* captureSelects("evt-pt-steered", "sid-steered", 26);
          const steeredRunItemSelect = steeredStatements.find(
            ([query]) =>
              query.includes("SELECT payload_json") &&
              query.includes("orchestration_v2_projection_turn_items_fold_run_idx"),
          );
          assert.isDefined(steeredRunItemSelect);
          assert.include(steeredRunItemSelect[0], "LIMIT 1");
          const steeredRunItemPlan = yield* explain(
            steeredRunItemSelect[0],
            steeredRunItemSelect[1],
          );
          assert.isTrue(
            steeredRunItemPlan.some((detail) =>
              /USING INDEX orchestration_v2_projection_turn_items_fold_run_idx \(run_id=\?\)/.test(
                detail,
              ),
            ),
            `Expected indexed run-ordinal LIMIT 1 lookup, got: ${steeredRunItemPlan.join(" | ")}`,
          );

          const fallbackStatements = yield* captureSelects("evt-pt-fallback", "sid-fallback", 25);
          const fallbackItemSelect = fallbackStatements.find(
            ([query]) =>
              query.includes("SELECT payload_json") &&
              query.includes("orchestration_v2_projection_turn_items_message_ordinal_idx"),
          );
          assert.isDefined(fallbackItemSelect);
          const fallbackItemPlan = yield* explain(fallbackItemSelect[0], fallbackItemSelect[1]);
          assert.isTrue(
            fallbackItemPlan.some((detail) =>
              /USING INDEX orchestration_v2_projection_turn_items_message_ordinal_idx \(thread_id=\? AND <expr>=\?\)/.test(
                detail,
              ),
            ),
            `Expected indexed message-ordinal fallback lookup, got: ${fallbackItemPlan.join(" | ")}`,
          );
        }).pipe(Effect.provide(makeRegistryTestLayer(baseDir)));

        for (const [sessionId, scheduledFresh, runId] of [
          ["sid-routine", false, undefined],
          ["sid-direct", true, RunId.make("run-24")],
          ["sid-fallback", true, RunId.make("run-25")],
          ["sid-steered", true, RunId.make("run-26")],
        ] as const) {
          yield* expectPublishedSession({
            baseDir,
            agent: "claude",
            sessionId,
            threadId,
            scheduledFresh,
            ...(runId === undefined ? {} : { runId }),
          });
        }
      }),
  );
});
