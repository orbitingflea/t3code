import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderTurnStartServiceTestkit from "../../testkit/ProviderTurnStartFixtures.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { Provider, Story, Thread } from "../../testkit/story/Story.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";

const layerPlatformTest = Layer.merge(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer),
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-fork-interrupt-keeps-results-",
});

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const driver = ProviderDriverKind.make("codex");
const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: { driverKind: driver, continuationKey: "codex:test" },
  displayName: "Codex test",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter: {
    instanceId: modelSelection.instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => Effect.die("runs here never reach a provider"),
  } as ProviderAdapter.ProviderAdapter["Service"],
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;

const layerTest = Layer.mergeAll(
  RuntimeLayer.layer,
  RuntimeLayer.layerEventSink,
  ThreadCommandExecutor.layer,
  ProviderContinuationRequests.layer,
  IdAllocator.layer,
).pipe(
  Layer.provideMerge(RuntimeLayer.layerProjectService),
  Layer.provide(
    Layer.mock(WorkspacePaths.WorkspacePaths)({
      normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
    }),
  ),
  Layer.provide(ProviderTurnStartServiceTestkit.layer),
  Layer.provide(
    Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({
      getAvailable: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      invalidate: () => Effect.void,
    }),
  ),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(
    CheckpointStore.layer.pipe(
      Layer.provide(
        VcsDriverRegistry.layer.pipe(
          Layer.provide(VcsProcess.layer),
          Layer.provide(layerServerConfig),
          Layer.provide(layerPlatformTest),
        ),
      ),
    ),
  ),
  Layer.provide(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(ModelManifest.layerTest),
  Layer.provide(
    Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
      getInstance: (instanceId) =>
        Effect.succeed(instanceId === providerInstance.instanceId ? providerInstance : undefined),
      listInstances: Effect.succeed([providerInstance]),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.never,
    }),
  ),
  Layer.provide(layerPlatformTest),
);

it.layer(layerTest)("interrupting a run whose finished results wait in a queued wake", (it) => {
  it.effect("keeps that wake, which starts after the interrupt, and disposes a running task", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const projects = yield* ProjectService.ProjectService;
      const projectId = ProjectId.make("project:interrupt-keeps-results");
      const threadId = ThreadId.make("thread:interrupt-keeps-results");
      yield* projects.create({
        commandId: CommandId.make("create-project:interrupt-keeps-results"),
        projectId,
        title: "Interrupt keeps results",
        workspaceRoot: "/workspace/interrupt-keeps-results",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("create-thread:interrupt-keeps-results"),
        threadId,
        projectId,
        title: "Lead",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("send:interrupt-keeps-results"),
        threadId,
        messageId: MessageId.make("message:interrupt-keeps-results:lead"),
        text: "Delegate the work and keep going",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      const lead = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("delegate:interrupt-keeps-results"),
        parentThreadId: threadId,
        parentRunId: lead.id,
        parentNodeId: lead.rootNodeId!,
        task: "Write the report",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
      });
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("delegate:interrupt-keeps-results:running"),
        parentThreadId: threadId,
        parentRunId: lead.id,
        parentNodeId: lead.rootNodeId!,
        task: "Keep researching",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
      });
      const delegated = (yield* orchestrator.getThreadProjection(threadId)).subagents;
      const task = delegated.find((candidate) => candidate.prompt === "Write the report")!;
      const running = delegated.find((candidate) => candidate.prompt === "Keep researching")!;
      const childRun = (yield* orchestrator.getThreadProjection(task.childThreadId!)).runs[0]!;
      const now = yield* DateTime.now;
      const beforeResult = yield* sink.latestSequence();
      yield* sink.write({
        events: [
          {
            id: EventId.make(`event:${childRun.id}:completed`),
            type: "run.updated",
            threadId: task.childThreadId!,
            runId: childRun.id,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: { ...childRun, status: "completed", completedAt: now },
          },
        ],
      });
      const resultReserved = yield* sink
        .stream({ afterSequence: beforeResult, eventType: "message.updated" })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "message.updated" &&
              stored.event.payload.delegatedCompletion?.taskIds.includes(task.id) === true,
          ),
          Stream.take(1),
          Stream.runHead,
        );
      const wakeMessageId =
        resultReserved._tag === "Some" && resultReserved.value.event.type === "message.updated"
          ? resultReserved.value.event.payload.id
          : undefined;
      const queued = yield* orchestrator.getThreadProjection(threadId);
      const wake = queued.runs.find((run) => run.userMessageId === wakeMessageId);
      assert.equal(wake?.status, "queued", "the finished result waits in a wake behind the lead");
      assert.equal(
        queued.subagents.find((candidate) => candidate.id === task.id)?.completionDelivery?.state,
        "claimed",
      );

      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("interrupt:interrupt-keeps-results"),
        threadId,
        runId: lead.id,
        reason: "Stopped by an agent: run open too long",
      });
      yield* orchestrator.resumeQueuedRuns;

      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(after.runs.find((run) => run.id === lead.id)?.status, "interrupted");
      assert.equal(
        after.subagents.find((candidate) => candidate.id === task.id)?.completionDelivery?.state,
        "claimed",
        "the finished result still belongs to the kept wake",
      );
      assert.equal(
        after.subagents.find((candidate) => candidate.id === running.id)?.completionDelivery?.state,
        "disposed",
        "a task still running at the interrupt no longer wakes the lead",
      );
      assert.equal(
        after.runs.find((run) => run.id === wake!.id)?.status,
        "starting",
        "the wake that carries the result starts once the interrupted run ends",
      );
    }),
  );
});

describe("interrupting a run whose finished result is reserved but not yet dispatched", () => {
  it.effect(
    "keeps the reserved delivery so the continuation offer dispatches and starts the wake",
    () =>
      Effect.gen(function* () {
        // Hold continuation consumption until after the interrupt so the offer stays queued behind it.
        const offerQueued = yield* Deferred.make<void>();
        const releaseContinuation = yield* Deferred.make<void>();
        const continuationRequests = Layer.effect(
          ProviderContinuationRequests.ProviderContinuationRequests,
          Effect.map(
            Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>(),
            (queue) => ({
              offer: (request) =>
                Queue.offer(queue, request).pipe(
                  Effect.andThen(Deferred.succeed(offerQueued, undefined)),
                  Effect.asVoid,
                ),
              take: Deferred.await(releaseContinuation).pipe(
                Effect.andThen(Queue.take(queue)),
                Effect.map((request) => ({ request, release: () => {}, settle: () => {} })),
              ),
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const sink = yield* EventSink.EventSinkV2;
          const projectId = ProjectId.make("project:interrupt-keeps-reserved");
          const threadId = ThreadId.make("thread:interrupt-keeps-reserved");
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("create-thread:interrupt-keeps-reserved"),
            threadId,
            projectId,
            title: "Lead",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("send:interrupt-keeps-reserved"),
            threadId,
            messageId: MessageId.make("message:interrupt-keeps-reserved:lead"),
            text: "Delegate the work and keep going",
            attachments: [],
            modelSelection,
            dispatchMode: { type: "start_immediately" },
          });
          const lead = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            createdBy: "agent",
            creationSource: "mcp",
            commandId: CommandId.make("delegate:interrupt-keeps-reserved:done"),
            parentThreadId: threadId,
            parentRunId: lead.id,
            parentNodeId: lead.rootNodeId!,
            task: "Write the report",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
          });
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            createdBy: "agent",
            creationSource: "mcp",
            commandId: CommandId.make("delegate:interrupt-keeps-reserved:running"),
            parentThreadId: threadId,
            parentRunId: lead.id,
            parentNodeId: lead.rootNodeId!,
            task: "Keep researching",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
          });
          const delegated = (yield* orchestrator.getThreadProjection(threadId)).subagents;
          const task = delegated.find((candidate) => candidate.prompt === "Write the report")!;
          const running = delegated.find((candidate) => candidate.prompt === "Keep researching")!;
          const childRun = (yield* orchestrator.getThreadProjection(task.childThreadId!)).runs[0]!;
          const now = yield* DateTime.now;
          const beforeResult = yield* sink.latestSequence();
          yield* sink.write({
            events: [
              {
                id: EventId.make(`event:${childRun.id}:completed`),
                type: "run.updated",
                threadId: task.childThreadId!,
                runId: childRun.id,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: now,
                payload: { ...childRun, status: "completed", completedAt: now },
              },
            ],
          });
          yield* sink.stream({ afterSequence: beforeResult, eventType: "subagent.updated" }).pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.id === task.id &&
                stored.event.payload.completionDelivery?.state === "claimed",
            ),
            Stream.take(1),
            Stream.runDrain,
          );
          yield* Deferred.await(offerQueued);
          const reserved = yield* orchestrator.getThreadProjection(threadId);
          const delivery = reserved.runs.find((run) => run.id === lead.id)?.delegatedCompletion
            ?.delivery;
          assert.isNotNull(delivery);
          assert.isUndefined(
            reserved.messages.find((message) => message.id === delivery!.messageId),
            "the wake message has not been dispatched yet",
          );

          const beforeInterrupt = yield* sink.latestSequence();
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("interrupt:interrupt-keeps-reserved"),
            threadId,
            runId: lead.id,
            reason: "Stopped by an agent: run open too long",
          });

          const afterInterrupt = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(
            afterInterrupt.runs.find((run) => run.id === lead.id)?.status,
            "interrupted",
          );
          assert.equal(
            afterInterrupt.subagents.find((candidate) => candidate.id === task.id)
              ?.completionDelivery?.state,
            "claimed",
            "the finished result stays claimed while its reserved delivery waits for dispatch",
          );
          assert.equal(
            afterInterrupt.subagents.find((candidate) => candidate.id === running.id)
              ?.completionDelivery?.state,
            "disposed",
            "a task still running at the interrupt no longer wakes the lead",
          );
          assert.deepEqual(
            afterInterrupt.runs.find((run) => run.id === lead.id)?.delegatedCompletion?.delivery,
            delivery,
          );

          // Release the continuation worker now, as when dispatch happens or retries after the interrupt.
          yield* Deferred.succeed(releaseContinuation, undefined);
          yield* sink.stream({ afterSequence: beforeInterrupt, eventType: "message.updated" }).pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "message.updated" &&
                stored.event.payload.id === delivery!.messageId,
            ),
            Stream.take(1),
            Stream.runDrain,
          );
          const afterDispatch = yield* orchestrator.getThreadProjection(threadId);
          const wake = afterDispatch.runs.find((run) => run.userMessageId === delivery!.messageId);
          assert.equal(
            wake?.status,
            "starting",
            "the queued offer dispatches and starts the wake after the interrupted run ends",
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: "interrupt-keeps-reserved" },
              ProviderAdapterRegistry.layerSingle(providerInstance.orchestrationAdapter),
              { runEffectWorker: false, continuationRequests },
            ),
          ),
        );
      }),
  );
});

it.effect.each(["pending", "in-flight-fail", "in-flight-ok"] as const)(
  "interrupting a run whose finished result was steered in (%s) re-dispatches it as a wake",
  (steerTiming) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(`interrupt-keeps-steered-${steerTiming}`);
      const threadId = ThreadId.make(`thread:interrupt-keeps-steered:${steerTiming}`);
      const started: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
      const activeTurns = new Map<
        ProviderTurnId,
        {
          readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterEvent>;
          readonly turn: ProviderAdapter.ProviderAdapterTurnInput;
          readonly providerTurn: {
            readonly id: ProviderTurnId;
            readonly providerThreadId: ProviderThreadId;
            readonly nodeId: ProviderAdapter.ProviderAdapterTurnInput["rootNodeId"];
            readonly runAttemptId: ProviderAdapter.ProviderAdapterTurnInput["attemptId"];
            readonly nativeTurnRef: {
              readonly driver: ProviderDriverKind;
              readonly nativeId: string;
              readonly strength: "strong";
            };
            readonly ordinal: number;
            readonly status: "running";
            readonly startedAt: DateTime.Utc;
            readonly completedAt: null;
          };
        }
      >();
      const steerEntered = yield* Deferred.make<void>();
      const releaseSteer = yield* Deferred.make<void>();
      let steerCalls = 0;
      let interruptCalls = 0;
      const capabilities = {
        ...CodexProviderCapabilities,
        turns: {
          ...CodexProviderCapabilities.turns,
          supportsActiveSteering: true,
          activeSteeringInterruptsTools: false,
        },
      };
      const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
        instanceId: modelSelection.instanceId,
        driver,
        getCapabilities: () => Effect.succeed(capabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
        openSession: (input) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
            return {
              instanceId: modelSelection.instanceId,
              driver,
              providerSessionId: input.providerSessionId,
              providerSession: {
                id: input.providerSessionId,
                driver,
                providerInstanceId: modelSelection.instanceId,
                status: "ready",
                cwd,
                model: modelSelection.model,
                capabilities,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.fromQueue(events),
              ensureThread: ({ threadId: targetThreadId }) =>
                Effect.succeed({
                  id: ProviderThreadId.make(`provider-thread:${targetThreadId}`),
                  driver,
                  providerInstanceId: modelSelection.instanceId,
                  providerSessionId: input.providerSessionId,
                  appThreadId: targetThreadId,
                  ownerNodeId: null,
                  nativeThreadRef: {
                    driver,
                    nativeId: `native-thread:${targetThreadId}`,
                    strength: "strong",
                  },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                }),
              resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
              startTurn: (turn) =>
                Effect.gen(function* () {
                  if (turn.threadId === threadId) started.push(turn);
                  const providerTurnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
                  const providerTurn = {
                    id: providerTurnId,
                    providerThreadId: turn.providerThread.id,
                    nodeId: turn.rootNodeId,
                    runAttemptId: turn.attemptId,
                    nativeTurnRef: {
                      driver,
                      nativeId: `native:${turn.attemptId}`,
                      strength: "strong" as const,
                    },
                    ordinal: turn.providerTurnOrdinal,
                    status: "running" as const,
                    startedAt: now,
                    completedAt: null,
                  };
                  activeTurns.set(providerTurnId, { events, turn, providerTurn });
                  yield* Queue.offer(events, {
                    type: "provider_turn.updated",
                    driver,
                    providerTurn,
                  });
                }),
              steerTurn: (turn) =>
                Effect.gen(function* () {
                  steerCalls += 1;
                  if (steerTiming === "pending") return;
                  yield* Deferred.succeed(steerEntered, undefined);
                  yield* Deferred.await(releaseSteer);
                  if (steerTiming === "in-flight-ok") return;
                  return yield* new ProviderAdapter.ProviderAdapterSteerRunError({
                    driver,
                    providerThreadId: turn.providerThread.id,
                    providerTurnId: turn.providerTurnId,
                    cause: "turn interrupted before steering was accepted",
                  });
                }),
              interruptTurn: ({ providerTurnId }) =>
                Effect.gen(function* () {
                  interruptCalls += 1;
                  const active = activeTurns.get(providerTurnId);
                  if (active === undefined) return;
                  const completedAt = yield* DateTime.now;
                  yield* Queue.offer(active.events, {
                    type: "provider_turn.updated",
                    driver,
                    providerTurn: {
                      ...active.providerTurn,
                      status: "interrupted",
                      completedAt,
                    },
                  });
                  yield* Queue.offer(active.events, {
                    type: "turn.terminal",
                    driver,
                    providerThreadId: active.providerTurn.providerThreadId,
                    providerTurnId: active.providerTurn.id,
                    runOrdinal: active.turn.runOrdinal,
                    status: "interrupted",
                    failure: null,
                    threadDisposition: "reusable",
                  });
                }),
              respondToRuntimeRequest: () => Effect.void,
              readThreadSnapshot: () => Effect.die("unused"),
              rollbackThread: () => Effect.die("unused"),
              forkThread: () => Effect.die("unused"),
            };
          }),
      };

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );

        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`create-thread:interrupt-keeps-steered:${steerTiming}`),
          threadId,
          projectId: ProjectId.make(`project:interrupt-keeps-steered:${steerTiming}`),
          title: "Lead",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`send:interrupt-keeps-steered:${steerTiming}`),
          threadId,
          messageId: MessageId.make(`message:interrupt-keeps-steered:${steerTiming}:lead`),
          text: "Delegate the work and keep going",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
        });
        const leadRunning = yield* watch(
          (event) =>
            event.threadId === threadId &&
            event.type === "provider-turn.updated" &&
            event.payload.status === "running",
        );
        yield* worker.drain();
        yield* Fiber.join(leadRunning);

        const lead = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make(`delegate:interrupt-keeps-steered:${steerTiming}:done`),
          parentThreadId: threadId,
          parentRunId: lead.id,
          parentNodeId: lead.rootNodeId!,
          task: "Write the report",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
        });
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make(`delegate:interrupt-keeps-steered:${steerTiming}:running`),
          parentThreadId: threadId,
          parentRunId: lead.id,
          parentNodeId: lead.rootNodeId!,
          task: "Keep researching",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
        });
        yield* worker.drain();

        const delegated = (yield* orchestrator.getThreadProjection(threadId)).subagents;
        const task = delegated.find((candidate) => candidate.prompt === "Write the report")!;
        const running = delegated.find((candidate) => candidate.prompt === "Keep researching")!;
        const childRun = (yield* orchestrator.getThreadProjection(task.childThreadId!)).runs[0]!;
        const now = yield* DateTime.now;
        const beforeResult = yield* sink.latestSequence();
        yield* sink.write({
          events: [
            {
              id: EventId.make(`event:${childRun.id}:completed`),
              type: "run.updated",
              threadId: task.childThreadId!,
              runId: childRun.id,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: { ...childRun, status: "completed", completedAt: now },
            },
          ],
        });
        const steeredEvent = yield* sink
          .stream({ afterSequence: beforeResult, eventType: "message.updated" })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "message.updated" &&
                stored.event.payload.delegatedCompletion?.taskIds.includes(task.id) === true,
            ),
            Stream.take(1),
            Stream.runHead,
          );
        const steeredMessage =
          steeredEvent._tag === "Some" && steeredEvent.value.event.type === "message.updated"
            ? steeredEvent.value.event.payload
            : undefined;
        assert.isDefined(steeredMessage);
        assert.equal(
          steeredMessage!.runId,
          lead.id,
          "completion delivery steers into the running lead instead of queueing a wake",
        );
        assert.notEqual(lead.userMessageId, steeredMessage!.id);

        const steerFiber =
          steerTiming === "pending" ? null : yield* worker.runOnce().pipe(Effect.forkScoped);
        if (steerFiber !== null) yield* Deferred.await(steerEntered);

        const beforeInterrupt = yield* sink.latestSequence();
        const leadInterrupted = yield* watch(
          (event) =>
            event.threadId === threadId &&
            event.type === "run.updated" &&
            event.payload.id === lead.id &&
            event.payload.status === "interrupted",
        );
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make(`interrupt:interrupt-keeps-steered:${steerTiming}`),
          threadId,
          runId: lead.id,
          reason: "Stopped by an agent: run open too long",
        });

        const whileInterrupting = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          whileInterrupting.subagents.find((candidate) => candidate.id === task.id)
            ?.completionDelivery?.state,
          "claimed",
          "the finished result stays claimed while its unaccepted steer waits for the interrupt to settle",
        );
        assert.equal(
          whileInterrupting.subagents.find((candidate) => candidate.id === running.id)
            ?.completionDelivery?.state,
          "disposed",
          "a task still running at the interrupt no longer wakes the lead",
        );
        assert.equal(
          whileInterrupting.runs.find((run) => run.id === lead.id)?.delegatedCompletion?.delivery
            ?.messageId,
          steeredMessage!.id,
        );

        const wakeCreated = yield* sink
          .stream({ afterSequence: beforeInterrupt, eventType: "run.created" })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.created" &&
                stored.event.payload.userMessageId === steeredMessage!.id,
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        if (steerFiber !== null) {
          yield* Deferred.succeed(releaseSteer, undefined);
          yield* Fiber.join(steerFiber);
        }
        yield* worker.drain();
        yield* Fiber.join(leadInterrupted);
        yield* Fiber.join(wakeCreated);

        const wakeRunning = yield* watch(
          (event) =>
            event.threadId === threadId &&
            event.type === "provider-turn.updated" &&
            event.payload.status === "running",
        );
        yield* worker.drain();
        yield* Fiber.join(wakeRunning);

        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(after.runs.find((run) => run.id === lead.id)?.status, "interrupted");
        assert.equal(
          after.subagents.find((candidate) => candidate.id === task.id)?.completionDelivery?.state,
          "claimed",
        );
        assert.equal(
          after.subagents.find((candidate) => candidate.id === running.id)?.completionDelivery
            ?.state,
          "disposed",
        );
        const wake = after.runs.find((run) => run.userMessageId === steeredMessage!.id);
        assert.isDefined(wake);
        assert.notEqual(wake!.id, lead.id);
        assert.equal(wake!.status, "running");
        assert.equal(interruptCalls, 1);
        assert.equal(steerCalls, steerTiming === "pending" ? 0 : 1);
        assert.equal(started.length, 2);
        assert.equal(started[1]?.message.messageId, steeredMessage!.id);
        assert.include(started[1]?.message.text ?? "", String(task.childThreadId));
        assert.include(started[1]?.message.text ?? "", `…${String(task.id).slice(-4)}`);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: `interrupt-keeps-steered-${steerTiming}` },
            ProviderAdapterRegistry.layerSingle(adapter),
            { runEffectWorker: false },
          ),
        ),
      );
    }),
);

describe("interrupting a run whose queued wake mixes a transferred remote reply and another finished task", () => {
  const story = Story.make({ name: "interrupt-mixed-cohort-delivery" });
  const remoteChild = {
    environmentId: EnvironmentId.make("box"),
    threadId: Thread.ref("mixed-remote"),
    label: "Box",
  };

  it.effect(
    "narrows the queued wake to the non-transferred task and hands the shared reply to its sibling",
    () => {
      const parent = Thread.ref("mixed-parent");
      const localChild = Thread.ref("mixed-local");
      const answer = RunId.make("run:mixed-shared-answer");
      return story(
        Story.runningTurn(parent, "ask about docs"),
        Story.when(Thread.delegate(parent, "docs", { remoteChild })),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.send(parent, "ask about tests and local work")),
        Story.turnStarts(parent),
        Story.when(Thread.delegate(parent, "tests", { remoteChild })),
        Story.when(
          Thread.delegate(parent, "local work", { as: localChild, completionWake: "always" }),
        ),
        Story.turnStarts(localChild),

        // Both children finish while the second run is busy and declines steer, so both batch into
        // one queued wake on the second run's cohort.
        Story.when(Thread.completeRemoteDelegated(parent, 1, answer, "SHARED_DONE")),
        Story.call(Provider.steerTurn, { threadId: parent, delegatedCompletion: true }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.emit(Provider.assistantMessage(localChild, "LOCAL_DONE")),
        Story.emit(Provider.turnCompleted(localChild)),
        Story.when(Thread.completeRemoteDelegated(parent, 0, answer, "SHARED_DONE")),

        // Interrupting the second run transfers the shared remote reply to the first run's task
        // while keeping the local child's finished result in a narrowed queued wake.
        Story.when(Thread.interrupt(parent, { holdQueue: false })),
        Story.turnInterrupts(parent),
        Story.turnStarts(parent, /^(?!.*SHARED_DONE)[\s\S]*LOCAL_DONE/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.turnStarts(parent, /^(?!.*LOCAL_DONE)[\s\S]*SHARED_DONE/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.projection(parent, ({ subagents }) => {
          assert.deepEqual(
            subagents.map((task) => task.completionDelivery?.state),
            ["delivered", "disposed", "delivered"],
          );
        }),
      );
    },
  );
});
