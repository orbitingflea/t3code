import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2DomainEventJson,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const threadId = ThreadId.make("thread:ingest-plan");
const instanceId = ProviderInstanceId.make("acp");
const originRunId = RunId.make("run:ingest-plan:origin");
const laterRunId = RunId.make("run:ingest-plan:later");

const plan: OrchestrationV2PlanArtifact = {
  id: PlanId.make("plan:ingest-plan"),
  threadId,
  runId: originRunId,
  nodeId: NodeId.make("node:ingest-plan"),
  status: "active",
  kind: "todo_list",
  steps: [{ id: "1", text: "Count to three", status: "running" }],
};

const layer = (() => {
  const database = SqlitePersistence.layerMemory;
  const stores = Layer.merge(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
  ).pipe(Layer.provide(database));
  const git = GitVcsDriver.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ingest-plan-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return ProviderEventIngestor.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        database,
        stores,
        EventSink.layer.pipe(Layer.provide(Layer.mergeAll(stores, database))),
        TurnItemPositionStore.layer.pipe(Layer.provide(database)),
        IdAllocator.layer,
        ThreadCommandExecutor.layer,
        ProviderInstanceRegistry.layerEmpty,
      ).pipe(Layer.provideMerge(git)),
    ),
  );
})();

const reportedBy = (runId: RunId) =>
  Effect.gen(function* () {
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const [event] = yield* ingestor.normalize({
      providerSessionId: ProviderSessionId.make("provider-session:ingest-plan"),
      providerInstanceId: instanceId,
      threadId,
      runId,
      event: { type: "plan.updated", driver: ProviderDriverKind.make("acp"), plan },
    });
    assert(event?.type === "plan.updated" && event.payload.kind === "todo_list");
    assert.equal(event.payload.runId, originRunId);
    return event.payload.reportedByRunId;
  });

const createThread = Effect.gen(function* () {
  const now = yield* DateTime.now;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  yield* eventSink.write({
    events: [
      {
        id: yield* idAllocator.allocate.event({ threadId }),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:ingest-plan"),
          title: "Plan",
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "test" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          branchPullRequest: null,
          activeOrderKey: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      },
    ],
  });
});

describe("ProviderEventIngestor plan updates", () => {
  it.effect("records the run that reported each todo list update", () =>
    Effect.gen(function* () {
      yield* createThread;
      assert.equal(yield* reportedBy(laterRunId), laterRunId);
      assert.equal(yield* reportedBy(originRunId), originRunId);
    }).pipe(Effect.provide(layer)),
  );
});

describe("ProviderEventIngestor progress writes", () => {
  it.effect(
    "stores tool nodes, command items and messages exactly as the JSON event codec encodes them",
    () =>
      Effect.gen(function* () {
        yield* createThread;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const eventStore = yield* EventStore.EventStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const driver = ProviderDriverKind.make("acp");
        const startedAt = DateTime.makeUnsafe("2026-03-01T10:00:00.123Z");
        const nativeItemRef = { driver, nativeId: "  call-1  ", strength: "strong" as const };
        const node: OrchestrationV2ExecutionNode = {
          id: NodeId.make("node:ingest-tool"),
          threadId,
          runId: null,
          parentNodeId: null,
          rootNodeId: NodeId.make("node:ingest-root"),
          kind: "tool_call",
          status: "running",
          countsForRun: true,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt,
          completedAt: null,
        };
        const item: OrchestrationV2TurnItem = {
          type: "command_execution",
          id: TurnItemId.make("item:ingest-tool"),
          threadId,
          runId: null,
          nodeId: node.id,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef,
          parentItemId: null,
          ordinal: 4,
          status: "completed",
          title: null,
          toolSource: { key: " shell ", name: "Shell", kind: "integration" },
          input: "ls",
          output: "a\nb",
          exitCode: 0,
          startedAt,
          completedAt: DateTime.makeUnsafe("2026-03-01T10:00:01Z"),
          updatedAt: startedAt,
        };
        const message: OrchestrationV2ConversationMessage = {
          createdBy: "agent",
          creationSource: "provider",
          id: MessageId.make("message:ingest-tool"),
          threadId,
          runId: null,
          nodeId: node.id,
          role: "assistant",
          text: "  partial  ",
          attachments: [],
          streaming: true,
          createdAt: startedAt,
          updatedAt: startedAt,
        };
        // Its notification source encodes to a legacy shape, so it cannot be stringified as decoded.
        const notice: OrchestrationV2ConversationMessage = {
          ...message,
          id: MessageId.make("message:ingest-notice"),
          notification: { source: { kind: "subagent" }, outcome: "completed", summary: "Done" },
        };
        const extraNode = { ...node, extra: "dropped" };
        const ingest = (event: ProviderEventIngestor.ProviderEventIngestInput["event"]) =>
          ingestor.ingestNormalized({
            providerSessionId: ProviderSessionId.make("provider-session:ingest-tool"),
            providerInstanceId: instanceId,
            threadId,
            event,
          });
        const stored = [
          ...(yield* ingest({ type: "node.updated", driver, node: extraNode })),
          ...(yield* ingest({ type: "turn_item.updated", driver, turnItem: item })),
          ...(yield* ingest({ type: "message.updated", driver, message })),
          ...(yield* ingest({ type: "message.updated", driver, message: notice })),
        ];
        assert.deepEqual(yield* ingest({ type: "node.updated", driver, node: extraNode }), []);
        assert.equal(stored.length, 4);
        const encode = Schema.encodeEffect(OrchestrationV2DomainEventJson);
        for (const { event, sequence } of stored) {
          const [row] = yield* sql<{
            readonly event_type: string;
            readonly occurred_at: string;
            readonly payload_json: string;
          }>`SELECT event_type, occurred_at, payload_json FROM orchestration_events WHERE sequence = ${sequence}`;
          const encoded = yield* encode(event);
          assert.deepEqual(row, {
            event_type: encoded.type,
            occurred_at: encoded.occurredAt,
            payload_json: JSON.stringify(encoded.payload),
          });
        }
        const replayed = yield* eventStore
          .read({ threadId, afterSequence: stored[0]!.sequence - 1 })
          .pipe(Stream.runCollect);
        assert.deepEqual(replayed, stored);
      }).pipe(Effect.provide(layer)),
  );
});

describe("ProviderEventIngestor steer placement", () => {
  it.effect(
    "[#2340][#2339] moves a dispatched steer past reserved streaming positions without reversing an earlier run-2 steer behind a promoted steer",
    () =>
      Effect.gen(function* () {
        yield* createThread;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const driver = ProviderDriverKind.make("acp");
        const now = DateTime.makeUnsafe("2026-03-01T10:00:00Z");
        const run1Id = RunId.make("run:steer-place:1");
        const run2Id = RunId.make("run:steer-place:2");
        const run2TurnId = ProviderTurnId.make("provider-turn:steer-place:2");
        const makeRun = (id: RunId, ordinal: number) => ({
          id,
          threadId,
          ordinal,
          status: ordinal === 1 ? ("interrupted" as const) : ("running" as const),
          userMessageId: MessageId.make(`message:prompt:${ordinal}`),
          rootNodeId: NodeId.make(`node:root:${ordinal}`),
          activeAttemptId: RunAttemptId.make(`attempt:${ordinal}`),
          providerInstanceId: instanceId,
          providerThreadId: ProviderThreadId.make("provider-thread:steer-place"),
          modelSelection: { instanceId, model: "test-model" },
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          queuePosition: null,
          requestedAt: now,
          startedAt: now,
          completedAt: ordinal === 1 ? now : null,
          checkpointId: null,
          contextHandoffId: null,
        });
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:run1"),
              type: "run.created",
              threadId,
              runId: run1Id,
              occurredAt: now,
              payload: makeRun(run1Id, 1),
            },
            {
              id: EventId.make("event:run2"),
              type: "run.created",
              threadId,
              runId: run2Id,
              occurredAt: now,
              payload: makeRun(run2Id, 2),
            },
          ],
        });

        const earlierSteerMsg = MessageId.make("message:steer-earlier");
        const promotedSteerMsg = MessageId.make("message:steer-promoted");
        const makeSteerItem = (
          messageId: MessageId,
          runId: RunId,
          providerTurnId: ProviderTurnId | null,
          inputIntent: "steer" | "promoted_queued_to_steer" | "queued_turn",
        ): OrchestrationV2TurnItem => ({
          type: "user_message",
          id: idAllocator.derive.userTurnItem({ messageId }),
          threadId,
          runId,
          nodeId: NodeId.make("node:root:2"),
          providerThreadId: ProviderThreadId.make("provider-thread:steer-place"),
          providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "pending",
          title: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          createdBy: "user",
          creationSource: "web",
          messageId,
          inputIntent,
          text: String(messageId),
          attachments: [],
        });

        // Promoted steer originally lived in run 1, then stayed queued before promotion.
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:promoted-run1"),
              type: "turn-item.updated",
              threadId,
              runId: run1Id,
              occurredAt: now,
              payload: makeSteerItem(
                promotedSteerMsg,
                run1Id,
                ProviderTurnId.make("turn:1"),
                "steer",
              ),
            },
            {
              id: EventId.make("event:earlier-run2"),
              type: "turn-item.updated",
              threadId,
              runId: run2Id,
              occurredAt: now,
              payload: makeSteerItem(earlierSteerMsg, run2Id, run2TurnId, "steer"),
            },
          ],
        });
        // Promote the old run-1 steer into run 2 after earlierSteerMsg is already in run 2.
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:promoted-run2"),
              type: "turn-item.updated",
              threadId,
              runId: run2Id,
              occurredAt: now,
              payload: makeSteerItem(
                promotedSteerMsg,
                run2Id,
                run2TurnId,
                "promoted_queued_to_steer",
              ),
            },
          ],
        });
        // Normalization must move the promoted steer into run 2 ahead of any dispatch fallback.
        const earlierBeforeDispatch = yield* projections.getTurnItem({
          threadId,
          itemId: idAllocator.derive.userTurnItem({ messageId: earlierSteerMsg }),
        });
        const promotedBeforeDispatch = yield* projections.getTurnItem({
          threadId,
          itemId: idAllocator.derive.userTurnItem({ messageId: promotedSteerMsg }),
        });
        assert.isNotNull(earlierBeforeDispatch);
        assert.isNotNull(promotedBeforeDispatch);
        assert.isBelow(earlierBeforeDispatch.ordinal, promotedBeforeDispatch.ordinal);
        // Reserve a streaming-held reasoning position without persisting a turn item row yet.
        const heldReasoningId = TurnItemId.make("item:held-reasoning");
        const heldOrdinal = yield* positions.allocate({
          threadId,
          turnItemId: heldReasoningId,
          runId: run2Id,
        });

        // Dispatch promotedSteerMsg at prompt start: it must move past heldReasoningId without
        // moving earlierSteerMsg behind it.
        yield* ingestor.ingestNormalized({
          providerSessionId: ProviderSessionId.make("provider-session:steer-place"),
          providerInstanceId: instanceId,
          threadId,
          runId: run2Id,
          event: {
            type: "steer.updated",
            driver,
            threadId,
            runId: run2Id,
            messageId: promotedSteerMsg,
            status: "pending",
            atPromptStart: true,
          },
        });

        const earlierItem = yield* projections.getTurnItem({
          threadId,
          itemId: idAllocator.derive.userTurnItem({ messageId: earlierSteerMsg }),
        });
        const promotedItem = yield* projections.getTurnItem({
          threadId,
          itemId: idAllocator.derive.userTurnItem({ messageId: promotedSteerMsg }),
        });
        assert.isNotNull(earlierItem);
        assert.isNotNull(promotedItem);
        assert.isAbove(promotedItem.ordinal, heldOrdinal);
        assert.isBelow(earlierItem.ordinal, promotedItem.ordinal);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "marks a steer's recorded captain moves told atomically when the read receipt completes it",
    () =>
      Effect.gen(function* () {
        yield* createThread;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const now = yield* DateTime.now;
        const childThreadId = ThreadId.make("thread:moved-child");
        const runId = RunId.make("run:steer-captain-moves:1");
        const providerThreadId = ProviderThreadId.make("provider-thread:steer-captain-moves");
        const providerTurnId = ProviderTurnId.make("turn:steer-captain-moves:1");
        const steerMsg = MessageId.make("msg:steer-captain-moves");
        const moveItemId = TurnItemId.make("turn-item:captain-move:1");
        const steerItemId = idAllocator.derive.userTurnItem({ messageId: steerMsg });
        const driver = ProviderDriverKind.make("codex");

        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:captain-move-notice"),
              type: "turn-item.updated",
              threadId,
              occurredAt: now,
              payload: {
                id: moveItemId,
                threadId,
                runId: null,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                type: "system_notice",
                status: "completed",
                title: null,
                message: "Took over login",
                captainThread: {
                  threadId: childThreadId,
                  title: "login",
                  taken: true,
                  told: false,
                },
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("event:steer-with-captain-moves"),
              type: "turn-item.updated",
              threadId,
              runId,
              occurredAt: now,
              payload: {
                id: steerItemId,
                threadId,
                runId,
                nodeId: null,
                providerThreadId,
                providerTurnId,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                type: "user_message",
                status: "pending",
                title: null,
                createdBy: "user",
                creationSource: "web",
                messageId: steerMsg,
                inputIntent: "steer",
                text: "take care of login",
                attachments: [],
                captainMoveIds: [moveItemId],
                startedAt: now,
                completedAt: null,
                updatedAt: now,
              },
            },
          ],
        });

        const stored = yield* ingestor.ingestNormalized({
          providerSessionId: ProviderSessionId.make("provider-session:steer-captain-moves"),
          providerInstanceId: instanceId,
          threadId,
          runId,
          event: {
            type: "steer.updated",
            driver,
            threadId,
            runId,
            messageId: steerMsg,
            status: "completed",
          },
        });

        assert.strictEqual(stored.length, 2);
        const completedSteer = yield* projections.getTurnItem({ threadId, itemId: steerItemId });
        const moveNotice = yield* projections.getTurnItem({ threadId, itemId: moveItemId });
        if (completedSteer?.type !== "user_message") {
          assert.fail(`expected user_message, got ${completedSteer?.type}`);
        }
        assert.strictEqual(completedSteer.status, "completed");
        assert.isUndefined(completedSteer.captainMoveIds);
        if (moveNotice?.type !== "system_notice") {
          assert.fail(`expected system_notice, got ${moveNotice?.type}`);
        }
        assert.strictEqual(moveNotice.captainThread?.told, true);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "preserves recorded captain moves across steerDropped so a later completed receipt still marks them told",
    () =>
      Effect.gen(function* () {
        yield* createThread;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const now = yield* DateTime.now;
        const childThreadId = ThreadId.make("thread:moved-child-dropped");
        const runId = RunId.make("run:steer-captain-dropped:1");
        const providerThreadId = ProviderThreadId.make("provider-thread:steer-captain-dropped");
        const providerTurnId = ProviderTurnId.make("turn:steer-captain-dropped:1");
        const steerMsg = MessageId.make("msg:steer-captain-dropped");
        const moveItemId = TurnItemId.make("turn-item:captain-move-dropped:1");
        const steerItemId = idAllocator.derive.userTurnItem({ messageId: steerMsg });
        const driver = ProviderDriverKind.make("codex");

        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:captain-move-dropped-notice"),
              type: "turn-item.updated",
              threadId,
              occurredAt: now,
              payload: {
                id: moveItemId,
                threadId,
                runId: null,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                type: "system_notice",
                status: "completed",
                title: null,
                message: "Took over login",
                captainThread: {
                  threadId: childThreadId,
                  title: "login",
                  taken: true,
                  told: false,
                },
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("event:steer-dropped-with-captain-moves"),
              type: "turn-item.updated",
              threadId,
              runId,
              occurredAt: now,
              payload: {
                id: steerItemId,
                threadId,
                runId,
                nodeId: null,
                providerThreadId,
                providerTurnId,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                type: "user_message",
                status: "pending",
                title: null,
                createdBy: "user",
                creationSource: "web",
                messageId: steerMsg,
                inputIntent: "steer",
                text: "take care of login",
                attachments: [],
                captainMoveIds: [moveItemId],
                startedAt: now,
                completedAt: null,
                updatedAt: now,
              },
            },
          ],
        });

        yield* ingestor.ingestNormalized({
          providerSessionId: ProviderSessionId.make("provider-session:steer-captain-dropped"),
          providerInstanceId: instanceId,
          threadId,
          runId,
          event: {
            type: "steer.updated",
            driver,
            threadId,
            runId,
            messageId: steerMsg,
            status: "cancelled",
          },
        });

        const droppedSteer = yield* projections.getTurnItem({ threadId, itemId: steerItemId });
        if (droppedSteer?.type !== "user_message") {
          assert.fail(`expected user_message, got ${droppedSteer?.type}`);
        }
        assert.strictEqual(droppedSteer.steerDropped, true);
        assert.deepStrictEqual(droppedSteer.captainMoveIds, [moveItemId]);

        yield* ingestor.ingestNormalized({
          providerSessionId: ProviderSessionId.make("provider-session:steer-captain-dropped"),
          providerInstanceId: instanceId,
          threadId,
          runId,
          event: {
            type: "steer.updated",
            driver,
            threadId,
            runId,
            messageId: steerMsg,
            status: "completed",
          },
        });

        const completedSteer = yield* projections.getTurnItem({ threadId, itemId: steerItemId });
        const moveNotice = yield* projections.getTurnItem({ threadId, itemId: moveItemId });
        if (completedSteer?.type !== "user_message") {
          assert.fail(`expected user_message, got ${completedSteer?.type}`);
        }
        assert.strictEqual(completedSteer.status, "completed");
        assert.isUndefined(completedSteer.captainMoveIds);
        if (moveNotice?.type !== "system_notice") {
          assert.fail(`expected system_notice, got ${moveNotice?.type}`);
        }
        assert.strictEqual(moveNotice.captainThread?.told, true);
      }).pipe(Effect.provide(layer)),
  );
});
