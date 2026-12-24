import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AUTO_WINDOW_COMPACTION_ID_PREFIX } from "@t3tools/contracts/fork/idleCompactionLevels";
import {
  CheckpointId,
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/adapter";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";

import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../../config.ts";
import * as McpSessionRegistryTestkit from "../../mcp/McpSessionRegistry.testkit.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as IdleCompactionService from "../../orchestration-v2/IdleCompactionService.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderTurnStartServiceTestkit from "../../../testkit/ProviderTurnStartFixtures.ts";
import * as RuntimeLayer from "../../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import * as LastUserInput from "./lastUserInput.ts";

const driver = ProviderDriverKind.make("antigravity");
const instanceId = ProviderInstanceId.make("antigravity");
const modelSelection = {
  instanceId,
  model: "gemini-4-neon",
} satisfies ModelSelection;

const providerInstance = {
  instanceId,
  driverKind: driver,
  continuationIdentity: { driverKind: driver, continuationKey: "antigravity:test" },
  displayName: "Antigravity test",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter: {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(AcpProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => Effect.die("runs here never reach a provider"),
  } as ProviderAdapter.ProviderAdapter["Service"],
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;

const layerPlatformTest = Layer.merge(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer),
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-fork-antigravity-auto-compact-race-",
});

const layerTest = Layer.mergeAll(
  RuntimeLayer.layer,
  RuntimeLayer.layerEventSink,
  EffectOutbox.layer,
  ProjectionStore.layer,
  LastUserInput.layer,
  Layer.mock(ScheduledTaskService.ScheduledTaskService)({
    findSettled: () => Effect.succeed(null),
  }),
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
  Layer.provideMerge(
    ServerSettings.layerTest({
      providerInstances: {
        [instanceId]: {
          driver,
          enabled: true,
          config: {},
        },
      },
    }),
  ),
  Layer.provide(ModelManifest.layerTest),
  Layer.provide(
    Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
      getInstance: (candidate) =>
        Effect.succeed(candidate === providerInstance.instanceId ? providerInstance : undefined),
      listInstances: Effect.succeed([providerInstance]),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.never,
    }),
  ),
  Layer.provide(layerPlatformTest),
);

const runCaptureRaceScenario = Effect.fn("test.runCaptureRaceScenario")(function* (
  label: string,
  settle: (controls: {
    readonly threadId: ThreadId;
    readonly run: NonNullable<
      Effect.Success<
        ReturnType<Orchestrator.OrchestratorV2["Service"]["getThreadProjection"]>
      >["runs"][number]
    >;
    readonly captureEffectId: string;
    readonly now: DateTime.Utc;
  }) => Effect.Effect<
    { readonly emitsSecondCompletedRunUpdate: boolean },
    EventSink.EventSinkV2Error | EffectOutbox.EffectOutboxError | Orchestrator.OrchestratorV2Error,
    Orchestrator.OrchestratorV2 | EventSink.EventSinkV2 | EffectOutbox.EffectOutboxV2
  >,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const projects = yield* ProjectService.ProjectService;

  const projectId = ProjectId.make(`project:agy-compact-race:${label}`);
  const threadId = ThreadId.make(`thread:agy-compact-race:${label}`);

  let parkedOnCapture = false;
  const reactedToFirstCompletion = yield* Deferred.make<void>();
  const completedPasses = yield* Queue.unbounded<void>();
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      if (span.name === "EffectOutbox.awaitSettled") {
        parkedOnCapture = true;
        Deferred.doneUnsafe(reactedToFirstCompletion, Effect.void);
      }
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        if (span.name === "IdleCompactionService.compactWhenDue" && Exit.isSuccess(exit)) {
          Queue.offerUnsafe(completedPasses, undefined);
          Deferred.doneUnsafe(reactedToFirstCompletion, Effect.void);
        }
      };
      return span;
    },
  });

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const service = yield* IdleCompactionService.make;
      yield* service.start();
      // Let the forked domain-event subscription attach before seeding events.
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      yield* projects.create({
        commandId: CommandId.make(`create-project:${label}`),
        projectId,
        title: `Auto compact race ${label}`,
        workspaceRoot: `/workspace/agy-compact-race-${label}`,
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`create-thread:${label}`),
        threadId,
        projectId,
        title: `Auto compact race ${label}`,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`first-turn:${label}`),
        messageId: MessageId.make(`message-1:${label}`),
        threadId,
        text: "Summarize this repository",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: "start_immediately" },
      });

      yield* outbox.cancelUnsettled({
        threadId,
        effectTypes: ["provider-turn.start"],
        reason: "turn completion supplied by test fixture",
      });

      const initial = yield* orchestrator.getThreadProjection(threadId);
      const run = initial.runs[0]!;
      const providerThread = initial.providerThreads[0]!;
      const scope = initial.checkpointScopes[0]!;
      const captureEffectId = `effect:checkpoint.capture:${run.id}`;
      const now = yield* DateTime.now;

      yield* eventSink.writeWithEffects({
        commandId: CommandId.make(`turn-complete:${label}`),
        events: [
          {
            id: EventId.make(`provider-thread-usage:${label}`),
            type: "provider-thread.updated",
            threadId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...providerThread,
              status: "idle",
              contextUsage: { usedTokens: 260_000, maxTokens: 1_000_000 },
              updatedAt: now,
            },
          },
          {
            id: EventId.make(`run-completed:${label}`),
            type: "run.updated",
            threadId,
            runId: run.id,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...run,
              status: "completed",
              startedAt: now,
              completedAt: now,
              checkpointId: null,
            },
          },
        ],
        effects: [
          {
            id: captureEffectId,
            commandId: CommandId.make(`command:effect:checkpoint.capture:${run.id}`),
            threadId,
            request: { type: "checkpoint.capture", runId: run.id, scopeId: scope.id },
          },
        ],
      });

      yield* Deferred.await(reactedToFirstCompletion);
      // Drain any pass that already finished before capture settled (the buggy path).
      const alreadyFinished = !parkedOnCapture;
      if (alreadyFinished) {
        yield* Queue.take(completedPasses);
      }

      const beforeSettle = yield* orchestrator.getThreadProjection(threadId);
      const expectedCompactionId = MessageId.make(
        `${AUTO_WINDOW_COMPACTION_ID_PREFIX}${threadId}:${run.id}`,
      );
      assert.isFalse(
        beforeSettle.messages.some((message) => message.id === expectedCompactionId),
        "must not dispatch /compact while turn-end checkpoint capture is unsettled",
      );

      const { emitsSecondCompletedRunUpdate } = yield* settle({
        threadId,
        run,
        captureEffectId,
        now,
      });

      if (!alreadyFinished || emitsSecondCompletedRunUpdate) {
        yield* Queue.take(completedPasses);
      }

      const afterSettle = yield* orchestrator.getThreadProjection(threadId);
      return { afterSettle, expectedCompactionId, run };
    }),
  ).pipe(Effect.withTracer(tracer));
});

const claimAndSettleCapture = Effect.fn("test.claimAndSettleCapture")(function* (
  captureEffectId: string,
  outcome: "succeed" | "fail",
) {
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const workerId = "test-capture-worker";
  const claimed = yield* outbox.claimNext({ workerId });
  assert.isTrue(Option.isSome(claimed));
  assert.equal(Option.getOrThrow(claimed).id, captureEffectId);
  if (outcome === "succeed") {
    assert.isTrue(yield* outbox.succeed({ effectId: captureEffectId, workerId }));
  } else {
    assert.isTrue(
      yield* outbox.fail({
        effectId: captureEffectId,
        workerId,
        error: "simulated capture failure",
      }),
    );
  }
});

it.layer(layerTest)("Antigravity auto-compact window vs turn-end checkpoint capture", (it) => {
  it.effect(
    "dispatches /compact once turn-end checkpoint capture commits run.updated with checkpointId",
    () =>
      Effect.gen(function* () {
        const { afterSettle, expectedCompactionId } = yield* runCaptureRaceScenario(
          "capture-succeeds",
          ({ threadId, run, captureEffectId, now }) =>
            Effect.gen(function* () {
              const eventSink = yield* EventSink.EventSinkV2;
              const checkpointId = CheckpointId.make(`cp:${run.id}`);
              yield* eventSink.commitCommand({
                commandId: CommandId.make(`command:effect:checkpoint.capture:${run.id}`),
                threadId,
                commandType: "checkpoint.capture",
                acceptedAt: now,
                effects: [],
                events: [
                  {
                    id: EventId.make(`run-captured:${run.id}`),
                    type: "run.updated",
                    threadId,
                    runId: run.id,
                    providerInstanceId: instanceId,
                    occurredAt: now,
                    payload: {
                      ...run,
                      status: "completed",
                      startedAt: now,
                      completedAt: now,
                      checkpointId,
                    },
                  },
                ],
              });
              yield* claimAndSettleCapture(captureEffectId, "succeed");
              return { emitsSecondCompletedRunUpdate: true };
            }),
        );

        const compactionMessage = afterSettle.messages.find(
          (message) => message.id === expectedCompactionId,
        );
        assert.isDefined(compactionMessage);
        assert.equal(compactionMessage?.text, "/compact");
        assert.equal(compactionMessage?.idleCompaction, "beforeCacheExpires");
        assert.equal(afterSettle.runs.length, 2);
      }),
  );

  it.effect(
    "dispatches /compact when turn-end checkpoint capture fails without emitting a second run.updated",
    () =>
      Effect.gen(function* () {
        const { afterSettle, expectedCompactionId } = yield* runCaptureRaceScenario(
          "capture-fails",
          ({ captureEffectId }) =>
            Effect.gen(function* () {
              yield* claimAndSettleCapture(captureEffectId, "fail");
              return { emitsSecondCompletedRunUpdate: false };
            }),
        );

        const compactionMessage = afterSettle.messages.find(
          (message) => message.id === expectedCompactionId,
        );
        assert.isDefined(compactionMessage);
        assert.equal(compactionMessage?.text, "/compact");
        assert.equal(afterSettle.runs.length, 2);
      }),
  );

  it.effect(
    "skips /compact when Stop interrupts the run before turn-end checkpoint capture settles",
    () =>
      Effect.gen(function* () {
        const { afterSettle, expectedCompactionId } = yield* runCaptureRaceScenario(
          "stop-during-capture",
          ({ threadId, run, captureEffectId, now }) =>
            Effect.gen(function* () {
              const eventSink = yield* EventSink.EventSinkV2;
              yield* eventSink.commitCommand({
                commandId: CommandId.make(`command:effect:checkpoint.capture:${run.id}`),
                threadId,
                commandType: "checkpoint.capture",
                acceptedAt: now,
                effects: [],
                events: [
                  {
                    id: EventId.make(`run-interrupted:${run.id}`),
                    type: "run.updated",
                    threadId,
                    runId: run.id,
                    providerInstanceId: instanceId,
                    occurredAt: now,
                    payload: {
                      ...run,
                      status: "interrupted",
                      startedAt: now,
                      completedAt: now,
                      checkpointId: CheckpointId.make(`cp:${run.id}`),
                    },
                  },
                ],
              });
              yield* claimAndSettleCapture(captureEffectId, "succeed");
              return { emitsSecondCompletedRunUpdate: false };
            }),
        );

        assert.isFalse(afterSettle.messages.some((message) => message.id === expectedCompactionId));
        assert.equal(afterSettle.runs.length, 1);
      }),
  );

  it.effect(
    "skips /compact when a user message queues before turn-end checkpoint capture settles",
    () =>
      Effect.gen(function* () {
        const { afterSettle, expectedCompactionId } = yield* runCaptureRaceScenario(
          "user-message-during-capture",
          ({ threadId, run, captureEffectId, now }) =>
            Effect.gen(function* () {
              const orchestrator = yield* Orchestrator.OrchestratorV2;
              const eventSink = yield* EventSink.EventSinkV2;
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`follow-up:${run.id}`),
                messageId: MessageId.make(`message-2:${run.id}`),
                threadId,
                text: "One more thing",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
                dispatchMode: { type: "queue_after_active" },
              });
              yield* eventSink.commitCommand({
                commandId: CommandId.make(`command:effect:checkpoint.capture:${run.id}`),
                threadId,
                commandType: "checkpoint.capture",
                acceptedAt: now,
                effects: [],
                events: [
                  {
                    id: EventId.make(`run-captured-queued:${run.id}`),
                    type: "run.updated",
                    threadId,
                    runId: run.id,
                    providerInstanceId: instanceId,
                    occurredAt: now,
                    payload: {
                      ...run,
                      status: "completed",
                      startedAt: now,
                      completedAt: now,
                      checkpointId: CheckpointId.make(`cp:${run.id}`),
                    },
                  },
                ],
              });
              yield* claimAndSettleCapture(captureEffectId, "succeed");
              return { emitsSecondCompletedRunUpdate: true };
            }),
        );

        assert.isFalse(afterSettle.messages.some((message) => message.id === expectedCompactionId));
        assert.equal(afterSettle.runs.length, 2);
        assert.isTrue(afterSettle.messages.some((message) => message.text === "One more thing"));
      }),
  );
});
