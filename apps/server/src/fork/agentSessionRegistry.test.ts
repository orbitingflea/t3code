import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  NodeId,
  ProviderThreadId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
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
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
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

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("agentSessionRegistry", (it) => {
  it.effect(
    "publishes top-level and delegated sessions, skips provider-native subagents, and respects scheduledFresh",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const digest = yield* Digest.Digest;
        const now = yield* DateTime.now;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-sessions-" });

        const topThreadId = ThreadId.make("thread-top");
        const delegatedThreadId = ThreadId.make("thread-delegated");
        const nativeSubagentThreadId = ThreadId.make("thread-codex-native-sub");
        const scheduledRunId = RunId.make("run-sched");
        const clearRunId = RunId.make("run-clear");
        const fallbackSchedRunId = RunId.make("run-sched-fallback");
        const scheduledMsgId = MessageId.make("msg-sched");
        const clearMsgId = MessageId.make("msg-clear");
        const fallbackMsgId = MessageId.make("msg-sched-fallback");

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

          yield* sink.write({
            events: [
              threadCreatedEvent("evt-top", topThread, now),
              threadCreatedEvent("evt-delegated", delegatedThread, now),
              threadCreatedEvent("evt-native-sub", nativeSubagentThread, now),
              runEvent("evt-run-sched", "run.created", scheduledRun, now),
              runEvent("evt-run-clear", "run.created", clearRun, now),
              runEvent("evt-run-fallback", "run.created", fallbackSchedRun, now),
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
          ) => {
            const driver = ProviderDriverKind.make(driverName);
            const pt = makeProviderThread(threadId, ProviderThreadId.make(id), now, {
              driver,
              providerInstanceId: ProviderInstanceId.make(driverName),
              ownerNodeId,
              nativeThreadRef: { driver, nativeId: sessionId, strength: "strong" },
              firstRunOrdinal: lastRunOrdinal,
              lastRunOrdinal,
            });
            return sink.write({
              events: [providerThreadUpdatedEvent(eventId, pt, now)],
            });
          };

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
        assert.strictEqual(files.length, 4);

        for (const [agent, sessionId, threadId, scheduledFresh, runId] of [
          ["claude", "claude-sid-1", topThreadId, true, scheduledRunId],
          ["claude", "claude-sid-2", topThreadId, false, undefined],
          ["codex", "codex-sid-1", delegatedThreadId, false, undefined],
          ["agy", "agy-sid-1", topThreadId, true, fallbackSchedRunId],
        ] as const) {
          const hash = Hex.encode(
            yield* digest.digest(Digest.sha256, new TextEncoder().encode(sessionId)),
          );
          const parsed = yield* decodeUnknownJson(
            yield* fs.readFileString(path.join(sessionsDir, `${agent}-${hash}.json`)),
          );
          assert.deepStrictEqual(parsed, {
            v: 1,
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
        const digest = yield* Digest.Digest;
        const now = yield* DateTime.now;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-sessions-tx-" });

        const threadA = ThreadId.make("thread-a");
        const threadB = ThreadId.make("thread-b");
        const driver = ProviderDriverKind.make("codex");

        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const sql = yield* SqlClient.SqlClient;

          yield* sink.write({
            events: [
              threadCreatedEvent("evt-ta", makeThread(threadA, now), now),
              threadCreatedEvent("evt-tb", makeThread(threadB, now), now),
            ],
          });

          const missingRunPt = makeProviderThread(
            threadA,
            ProviderThreadId.make("pt-missing-run"),
            now,
            {
              driver,
              providerInstanceId: ProviderInstanceId.make("codex"),
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: "sid-missing-run", strength: "strong" },
              firstRunOrdinal: 99,
              lastRunOrdinal: 99,
            },
          );
          yield* sink.write({
            events: [providerThreadUpdatedEvent("evt-missing-run", missingRunPt, now)],
          });

          const rolledBackPt = makeProviderThread(
            threadA,
            ProviderThreadId.make("pt-rollback"),
            now,
            {
              driver,
              providerInstanceId: ProviderInstanceId.make("codex"),
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: "sid-rollback", strength: "strong" },
              firstRunOrdinal: null,
              lastRunOrdinal: null,
            },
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
          const initialPt = makeProviderThread(threadA, ProviderThreadId.make("pt-dup"), now, {
            driver,
            providerInstanceId: ProviderInstanceId.make("codex"),
            ownerNodeId: null,
            nativeThreadRef: { driver, nativeId: "sid-shared", strength: "strong" },
            firstRunOrdinal: null,
            lastRunOrdinal: null,
          });
          const newerPt = makeProviderThread(threadB, ProviderThreadId.make("pt-dup-2"), now, {
            driver,
            providerInstanceId: ProviderInstanceId.make("codex"),
            ownerNodeId: null,
            nativeThreadRef: { driver, nativeId: "sid-shared", strength: "strong" },
            firstRunOrdinal: null,
            lastRunOrdinal: null,
          });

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

        const hash = Hex.encode(
          yield* digest.digest(Digest.sha256, new TextEncoder().encode("sid-shared")),
        );
        const parsed = yield* decodeUnknownJson(
          yield* fs.readFileString(path.join(sessionsDir, `codex-${hash}.json`)),
        );
        assert.deepStrictEqual(parsed, {
          v: 1,
          sessionId: "sid-shared",
          threadId: threadB,
          scheduledFresh: false,
        });
      }),
  );

  it.effect(
    "serializes concurrent session file writes under the publish lane and tracks quiescence",
    () =>
      Effect.gen(function* () {
        const baseFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const digest = yield* Digest.Digest;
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
        const driver = ProviderDriverKind.make("codex");
        const makePt = (id: string, threadId: ThreadId) =>
          makeProviderThread(threadId, ProviderThreadId.make(id), now, {
            driver,
            providerInstanceId: ProviderInstanceId.make("codex"),
            ownerNodeId: null,
            nativeThreadRef: { driver, nativeId: "sid-ordered", strength: "strong" },
            firstRunOrdinal: null,
            lastRunOrdinal: null,
          });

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

          const first = yield* Effect.forkChild(
            sink.write({
              events: [providerThreadUpdatedEvent("evt-pt-ra", makePt("pt-ra", threadA), now)],
            }),
          );
          yield* Deferred.await(firstRenameReached);
          assert.isAbove(busyDuringFirstRename, 0);

          const second = yield* Effect.forkChild(
            sink.write({
              events: [providerThreadUpdatedEvent("evt-pt-rb", makePt("pt-rb", threadB), now)],
            }),
          );
          for (let i = 0; i < 10; i += 1) {
            yield* Effect.yieldNow;
          }
          assert.strictEqual(renameCount, 1);

          yield* Deferred.succeed(releaseFirstRename, undefined);
          yield* Fiber.join(first);
          yield* Fiber.join(second);
        }).pipe(Effect.provide(gatedLayer));

        assert.strictEqual(renameCount, 2);
        assert.isTrue(quiescence.isIdle());

        const hash = Hex.encode(
          yield* digest.digest(Digest.sha256, new TextEncoder().encode("sid-ordered")),
        );
        const parsed = yield* decodeUnknownJson(
          yield* baseFs.readFileString(
            path.join(baseDir, "public", "sessions", `codex-${hash}.json`),
          ),
        );
        assert.deepStrictEqual(parsed, {
          v: 1,
          sessionId: "sid-ordered",
          threadId: threadB,
          scheduledFresh: false,
        });
      }),
  );

  it.effect(
    "uses bounded indexed projection queries without scanning run or turn-item history",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const digest = yield* Digest.Digest;
        const now = yield* DateTime.now;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-sessions-plan-" });
        const threadId = ThreadId.make("thread-long");
        const driver = ProviderDriverKind.make("claudeAgent");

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

          const captureSelects = (eventId: string, sessionId: string, lastRunOrdinal: number) => {
            const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
            const pt = makeProviderThread(threadId, ProviderThreadId.make("pt-long"), now, {
              driver,
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: sessionId, strength: "strong" },
              firstRunOrdinal: 1,
              lastRunOrdinal,
            });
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
              /USING INDEX orchestration_v2_projection_turn_items_thread_run_idx \(thread_id=\? AND run_id=\?\)/.test(
                detail,
              ),
            ),
            `Expected indexed run turn-item lookup, got: ${directItemPlan.join(" | ")}`,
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
        ] as const) {
          const hash = Hex.encode(
            yield* digest.digest(Digest.sha256, new TextEncoder().encode(sessionId)),
          );
          const parsed = yield* decodeUnknownJson(
            yield* fs.readFileString(
              path.join(baseDir, "public", "sessions", `claude-${hash}.json`),
            ),
          );
          assert.deepStrictEqual(parsed, {
            v: 1,
            sessionId,
            threadId,
            scheduledFresh,
            ...(runId === undefined ? {} : { runId }),
          });
        }
      }),
  );
});
