import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2AppThread,
  type OrchestrationV2CommandOutputFrame,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeMuseAdapter } from "@t3tools/provider-muse/server";
import { MuseSettings } from "@t3tools/provider-muse/settings";
import { makeFakeMuse } from "@t3tools/provider-muse/testing";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import {
  appendTerminalOutput,
  EMPTY_TERMINAL_OUTPUT,
  type TerminalOutputState,
} from "@t3tools/shared/terminalOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as CommandOutputHub from "../CommandOutputHub.ts";
import * as EventSink from "../EventSink.ts";
import * as EventStore from "../EventStore.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProviderEventIngestor from "../ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "../ThreadCommandExecutor.ts";

const INSTANCE_ID = ProviderInstanceId.make("muse_hub_test");
const MODEL = "muse-spark-1.3-contributor";
const MODEL_SELECTION: ModelSelection = { instanceId: INSTANCE_ID, model: MODEL };
const ENABLED_MUSE_SETTINGS = Schema.decodeSync(MuseSettings)({ enabled: true });

const layerTestDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
const layerTestStores = Layer.merge(
  EventStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
).pipe(Layer.provide(layerTestDatabase));
const layerTestEventSink = EventSink.layer.pipe(
  Layer.provide(Layer.mergeAll(layerTestStores, layerTestDatabase)),
);
const layerGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-muse-hub-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerShared = Layer.mergeAll(
  layerTestDatabase,
  layerTestStores,
  layerTestEventSink,
  IdAllocator.layer,
  McpProviderSessions.layer,
  ThreadCommandExecutor.layer,
  ProviderInstanceRegistry.layerEmpty,
  TestProviderHost.layer(),
).pipe(Layer.provideMerge(layerGit));
const layerTest = Layer.mergeAll(
  layerShared,
  CommandOutputHub.layer.pipe(Layer.provide(layerShared)),
  ProviderEventIngestor.layer.pipe(Layer.provide(layerShared)),
);

function applyFrame(
  state: TerminalOutputState,
  frame: OrchestrationV2CommandOutputFrame,
): TerminalOutputState {
  return frame.kind === "replace"
    ? appendTerminalOutput({ ...EMPTY_TERMINAL_OUTPUT, truncated: frame.truncated }, frame.text)
    : appendTerminalOutput(state, frame.text);
}

const seedAppThread = (threadId: ThreadId, runId: RunId, rootNodeId: NodeId) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const appThread: OrchestrationV2AppThread = {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project:muse-hub"),
      title: "Muse command output",
      providerInstanceId: INSTANCE_ID,
      modelSelection: MODEL_SELECTION,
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
    };
    yield* eventSink.write({
      events: [
        {
          id: yield* idAllocator.allocate.event({ threadId }),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: appThread,
        },
        {
          id: yield* idAllocator.allocate.event({ threadId }),
          type: "node.updated",
          threadId,
          runId,
          nodeId: rootNodeId,
          occurredAt: now,
          payload: {
            id: rootNodeId,
            threadId,
            runId,
            parentNodeId: null,
            rootNodeId,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
      ],
    });
    return appThread;
  });

const openRoutedMuseSession = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const hub = yield* CommandOutputHub.CommandOutputHub;
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const fake = yield* makeFakeMuse({ idPrefix: "muse-hub", defaultModelId: MODEL });
    const adapter = yield* makeMuseAdapter({
      instanceId: INSTANCE_ID,
      settings: ENABLED_MUSE_SETTINGS,
      environment: { PATH: "/fake/bin" },
      createHost: async () => fake.host,
    });
    const providerSessionId = ProviderSessionId.make(`ps:${threadId}`);
    const runtimePolicy = {
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      cwd: null,
    };
    const session = yield* adapter.openSession({
      threadId,
      providerSessionId,
      modelSelection: MODEL_SELECTION,
      runtimePolicy,
    });
    const processed = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
    yield* session.events.pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          if (event.type === "command_output.delta") {
            yield* hub.append(event);
          } else {
            if (
              event.type === "turn_item.updated" &&
              event.turnItem.type === "command_execution" &&
              !isOrchestrationV2WorkActive(event.turnItem.status)
            ) {
              yield* hub.finish({ threadId: event.turnItem.threadId, itemId: event.turnItem.id });
            }
            yield* ingestor.ingestNormalized({
              providerSessionId,
              providerInstanceId: INSTANCE_ID,
              threadId,
              event,
            });
          }
          yield* Queue.offer(processed, event);
        }),
      ),
      Effect.forkScoped,
    );
    const providerThread = yield* session.ensureThread({
      threadId,
      modelSelection: MODEL_SELECTION,
      runtimePolicy,
    });
    const awaitProcessed = <T extends ProviderAdapter.ProviderAdapterEvent["type"]>(
      type: T,
      predicate: (event: Extract<ProviderAdapter.ProviderAdapterEvent, { type: T }>) => boolean,
    ) =>
      Effect.gen(function* () {
        while (true) {
          const event = yield* Queue.take(processed);
          if (event.type === type && predicate(event as never)) {
            return event as Extract<ProviderAdapter.ProviderAdapterEvent, { type: T }>;
          }
        }
      });
    return { fake, session, providerThread, runtimePolicy, awaitProcessed };
  });

const subscribeFrames = (threadId: ThreadId, itemId: TurnItemId) =>
  Effect.gen(function* () {
    const hub = yield* CommandOutputHub.CommandOutputHub;
    const frames = yield* Queue.unbounded<OrchestrationV2CommandOutputFrame | "ended">();
    yield* hub.subscribe({ threadId, itemId }).pipe(
      Stream.runForEach((frame) => Queue.offer(frames, frame)),
      Effect.andThen(Queue.offer(frames, "ended")),
      Effect.forkScoped,
    );
    return frames;
  });

const takeFrame = (frames: Queue.Queue<OrchestrationV2CommandOutputFrame | "ended">) =>
  Queue.take(frames).pipe(
    Effect.filterOrElse(
      (frame) => frame !== "ended",
      () => Effect.die("command output stream ended early"),
    ),
  );

const layer = it.layer(layerTest);

layer("MuseAdapter with CommandOutputHub", (it) => {
  it.effect(
    "streams live deltas to a late subscriber, handles replacement snapshots without duplication, and persists only start and completion rows",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread:muse-late-sub");
        const runId = RunId.make("run:muse-late-sub");
        const rootNodeId = NodeId.make("node:muse-late-sub");
        const appThread = yield* seedAppThread(threadId, runId, rootNodeId);
        const { fake, session, providerThread, runtimePolicy, awaitProcessed } =
          yield* openRoutedMuseSession(threadId);

        yield* session.startTurn({
          appThread,
          threadId,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("attempt:muse-late-sub"),
          rootNodeId,
          providerThread,
          message: {
            messageId: MessageId.make("msg:muse-late-sub"),
            text: "run tests",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          modelSelection: MODEL_SELECTION,
          runtimePolicy,
        });
        const turnId = (yield* fake.takeCall("turn/start")).commandId!;

        yield* fake.emit("item/started", {
          turnId,
          item: {
            itemId: "cmd-1",
            turnId,
            kind: "toolCall",
            tool: "bash",
            args: JSON.stringify({ command: "pnpm test" }),
            revision: 1,
            status: "inProgress",
            visibleOutput: "start\n",
          },
        });
        const started = yield* awaitProcessed(
          "turn_item.updated",
          (e) => e.turnItem.type === "command_execution",
        );
        const itemId = started.turnItem.id;
        yield* awaitProcessed(
          "command_output.delta",
          (e) => e.itemId === itemId && e.chunk === "start\n",
        );

        yield* fake.emit("item/delta", { itemId: "cmd-1", field: "output", delta: "chunk 1\n" });
        yield* fake.emit("item/delta", { itemId: "cmd-1", field: "output", delta: "chunk 2\n" });
        yield* awaitProcessed(
          "command_output.delta",
          (e) => e.itemId === itemId && e.chunk === "chunk 2\n",
        );

        // Late subscriber joins mid-command and receives the full live tail without duplication.
        const frames = yield* subscribeFrames(threadId, itemId);
        const first = yield* takeFrame(frames);
        assert.strictEqual(first.kind, "replace");
        assert.isTrue(first.running);
        let client = applyFrame(EMPTY_TERMINAL_OUTPUT, first);
        assert.strictEqual(client.text, "start\nchunk 1\nchunk 2\n");

        // Subsequent live delta arrives as an append frame.
        yield* TestClock.adjust("1 second");
        yield* fake.emit("item/delta", { itemId: "cmd-1", field: "output", delta: "chunk 3\n" });
        yield* awaitProcessed(
          "command_output.delta",
          (e) => e.itemId === itemId && e.chunk === "chunk 3\n",
        );
        const appended = yield* takeFrame(frames);
        assert.strictEqual(appended.kind, "append");
        client = applyFrame(client, appended);
        assert.strictEqual(client.text, "start\nchunk 1\nchunk 2\nchunk 3\n");

        // Higher-revision replacement snapshot replaces without duplicating prior text.
        yield* TestClock.adjust("1 second");
        yield* fake.emit("item/updated", {
          turnId,
          item: {
            itemId: "cmd-1",
            turnId,
            kind: "toolCall",
            revision: 2,
            status: "inProgress",
            visibleOutput: "snapshot v2\n",
          },
        });
        yield* awaitProcessed(
          "command_output.delta",
          (e) => e.itemId === itemId && e.chunk === "snapshot v2\n" && e.replace === true,
        );
        const replaced = yield* takeFrame(frames);
        assert.strictEqual(replaced.kind, "replace");
        assert.isTrue(replaced.running);
        client = applyFrame(client, replaced);
        assert.strictEqual(client.text, "snapshot v2\n");

        // Empty replacement clears the hub immediately for existing viewers, late viewers, and live reads.
        yield* TestClock.adjust("1 second");
        yield* fake.emit("item/updated", {
          turnId,
          item: {
            itemId: "cmd-1",
            turnId,
            kind: "toolCall",
            revision: 3,
            status: "inProgress",
            visibleOutput: "",
          },
        });
        yield* awaitProcessed("turn_item.updated", (e) => e.turnItem.id === itemId);
        yield* awaitProcessed(
          "command_output.delta",
          (e) => e.itemId === itemId && e.chunk === "" && e.replace === true,
        );
        const cleared = yield* takeFrame(frames);
        assert.deepStrictEqual(cleared, {
          kind: "replace",
          text: "",
          truncated: false,
          running: true,
        });
        client = applyFrame(client, cleared);
        assert.strictEqual(client.text, "");

        const hub = yield* CommandOutputHub.CommandOutputHub;
        const clearedRow = yield* projections.getTurnItem({ threadId, itemId });
        assert.isNotNull(clearedRow);
        const clearedLive = yield* hub.withLiveOutput(clearedRow!);
        assert.strictEqual(clearedLive.type, "command_execution");
        if (clearedLive.type === "command_execution") {
          assert.strictEqual(clearedLive.output, "");
        }
        const lateAfterClear = yield* subscribeFrames(threadId, itemId);
        assert.deepStrictEqual(yield* takeFrame(lateAfterClear), {
          kind: "replace",
          text: "",
          truncated: false,
          running: true,
        });

        // Subsequent delta appends cleanly onto the cleared tail.
        yield* TestClock.adjust("1 second");
        yield* fake.emit("item/delta", {
          itemId: "cmd-1",
          field: "output",
          delta: "fresh line\n",
        });
        yield* awaitProcessed(
          "command_output.delta",
          (e) => e.itemId === itemId && e.chunk === "fresh line\n" && e.replace === undefined,
        );
        const postClear = yield* takeFrame(frames);
        assert.strictEqual(postClear.kind, "append");
        assert.isTrue(postClear.running);
        client = applyFrame(client, postClear);
        assert.strictEqual(client.text, "fresh line\n");

        // Authoritative completion settles both CommandOutputHub and ProjectionStore.
        yield* TestClock.adjust("1 second");
        yield* fake.emit("item/completed", {
          turnId,
          item: {
            itemId: "cmd-1",
            turnId,
            kind: "toolCall",
            revision: 4,
            status: "completed",
            visibleOutput: "final authoritative output\n",
            exitCode: 0,
          },
        });
        yield* awaitProcessed(
          "turn_item.updated",
          (e) => e.turnItem.id === itemId && e.turnItem.status === "completed",
        );
        const finalFrame = yield* takeFrame(frames);
        assert.deepStrictEqual(finalFrame, {
          kind: "replace",
          text: "final authoritative output\n",
          truncated: false,
          running: false,
        });
        assert.strictEqual(yield* Queue.take(frames), "ended");

        const persisted = yield* projections.getTurnItem({ threadId, itemId });
        assert.isNotNull(persisted);
        assert.include(persisted!, {
          type: "command_execution",
          status: "completed",
          input: "pnpm test",
          output: "final authoritative output\n",
          exitCode: 0,
        });

        // Streaming deltas never wrote turn-item.updated rows (only rev 1, 2, 3, 4 did).
        const rows = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_events
          WHERE stream_id = ${threadId} AND event_type = 'turn-item.updated'
        `;
        assert.strictEqual(Number(rows[0]!.count), 4);
      }),
  );

  it.effect(
    "preserves both ends of large streamed output in storage when interrupted without item/completed",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("thread:muse-interrupt-ends");
        const runId = RunId.make("run:muse-interrupt-ends");
        const rootNodeId = NodeId.make("node:muse-interrupt-ends");
        const appThread = yield* seedAppThread(threadId, runId, rootNodeId);
        const { fake, session, providerThread, runtimePolicy, awaitProcessed } =
          yield* openRoutedMuseSession(threadId);

        yield* session.startTurn({
          appThread,
          threadId,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("attempt:muse-interrupt-ends"),
          rootNodeId,
          providerThread,
          message: {
            messageId: MessageId.make("msg:muse-interrupt-ends"),
            text: "stream huge log",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          modelSelection: MODEL_SELECTION,
          runtimePolicy,
        });
        const turnId = (yield* fake.takeCall("turn/start")).commandId!;
        const providerTurn = yield* awaitProcessed("provider_turn.updated", () => true);

        yield* fake.emit("item/started", {
          turnId,
          item: {
            itemId: "cmd-huge",
            turnId,
            kind: "toolCall",
            tool: "bash",
            args: JSON.stringify({ command: "cat huge.log" }),
            revision: 1,
            status: "inProgress",
          },
        });
        const started = yield* awaitProcessed(
          "turn_item.updated",
          (e) => e.turnItem.type === "command_execution",
        );
        const itemId = started.turnItem.id;

        const head = "BEGIN-SENTINEL\n";
        const body = "x".repeat(160 * 1024);
        const tail = "\nEND-SENTINEL\n";
        yield* fake.emit("item/delta", { itemId: "cmd-huge", field: "output", delta: head });
        yield* fake.emit("item/delta", { itemId: "cmd-huge", field: "output", delta: body });
        yield* fake.emit("item/delta", { itemId: "cmd-huge", field: "output", delta: tail });
        yield* awaitProcessed(
          "command_output.delta",
          (e) => e.itemId === itemId && e.chunk === tail,
        );

        const interrupting = yield* session
          .interruptTurn({ providerThread, providerTurnId: providerTurn.providerTurn.id })
          .pipe(Effect.forkScoped);
        yield* fake.takeCall("turn/interrupt");
        yield* fake.emit("turn/completed", { turnId, terminal: "cancelled" });
        yield* Fiber.join(interrupting);
        yield* awaitProcessed(
          "turn_item.updated",
          (e) => e.turnItem.id === itemId && e.turnItem.status === "interrupted",
        );

        const persisted = yield* projections.getTurnItem({ threadId, itemId });
        assert.isNotNull(persisted);
        assert.strictEqual(persisted!.type, "command_execution");
        if (persisted!.type === "command_execution") {
          assert.strictEqual(persisted!.status, "interrupted");
          assert.isTrue(persisted!.output?.startsWith(head));
          assert.isTrue(persisted!.output?.endsWith(tail));
        }
      }),
  );

  it.effect(
    "settles CommandOutputHub subscribers with authoritative output on failed and cancelled commands",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread:muse-fail-cancel");
        const runId = RunId.make("run:muse-fail-cancel");
        const rootNodeId = NodeId.make("node:muse-fail-cancel");
        const appThread = yield* seedAppThread(threadId, runId, rootNodeId);
        const { fake, session, providerThread, runtimePolicy, awaitProcessed } =
          yield* openRoutedMuseSession(threadId);

        yield* session.startTurn({
          appThread,
          threadId,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("attempt:muse-fail-cancel"),
          rootNodeId,
          providerThread,
          message: {
            messageId: MessageId.make("msg:muse-fail-cancel"),
            text: "run failing and cancelled commands",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          modelSelection: MODEL_SELECTION,
          runtimePolicy,
        });
        const turnId = (yield* fake.takeCall("turn/start")).commandId!;

        for (const scenario of [
          {
            itemId: "cmd-fail",
            status: "failed",
            failureReason: "Command exited 2",
            visibleOutput: "stderr detail\n",
            exitCode: 2,
            expectedText: "Command exited 2\nstderr detail\n",
          },
          {
            itemId: "cmd-cancel",
            status: "cancelled",
            visibleOutput: "partial before cancel\n",
            expectedText: "partial before cancel\n",
          },
        ] as const) {
          yield* fake.emit("item/started", {
            turnId,
            item: {
              itemId: scenario.itemId,
              turnId,
              kind: "toolCall",
              tool: "bash",
              args: JSON.stringify({ command: "run" }),
              revision: 1,
              status: "inProgress",
            },
          });
          const opened = yield* awaitProcessed(
            "turn_item.updated",
            (e) =>
              e.turnItem.type === "command_execution" &&
              e.turnItem.nativeItemRef?.nativeId === scenario.itemId,
          );
          const itemId = opened.turnItem.id;
          yield* fake.emit("item/delta", {
            itemId: scenario.itemId,
            field: "output",
            delta: "streamed\n",
          });
          yield* awaitProcessed(
            "command_output.delta",
            (e) => e.itemId === itemId && e.chunk === "streamed\n",
          );
          const frames = yield* subscribeFrames(threadId, itemId);
          assert.strictEqual((yield* takeFrame(frames)).text, "streamed\n");

          yield* TestClock.adjust("1 second");
          yield* fake.emit("item/completed", {
            turnId,
            item: {
              itemId: scenario.itemId,
              turnId,
              kind: "toolCall",
              revision: 2,
              status: scenario.status,
              visibleOutput: scenario.visibleOutput,
              ...("failureReason" in scenario ? { failureReason: scenario.failureReason } : {}),
              ...("exitCode" in scenario ? { exitCode: scenario.exitCode } : {}),
            },
          });
          yield* awaitProcessed(
            "turn_item.updated",
            (e) => e.turnItem.id === itemId && e.turnItem.status === scenario.status,
          );
          assert.deepStrictEqual(yield* takeFrame(frames), {
            kind: "replace",
            text: scenario.expectedText,
            truncated: false,
            running: false,
          });
          assert.strictEqual(yield* Queue.take(frames), "ended");
        }
      }),
  );
});
