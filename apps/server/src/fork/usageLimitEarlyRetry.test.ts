import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { makeRun } from "../../testkit/PersistenceFixtures.ts";
import { layerNoTaskFolders } from "../../testkit/ProviderTurnStartFixtures.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerSourceControlHost from "../sourceControl/ServerSourceControlHost.ts";
import * as SourceControlBuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { earlyLimitRecoveryCommand, nextThreadRetry } from "./usageLimitEarlyRetry.ts";
import { limitRecoveryCommand } from "../orchestration-v2/usageLimitRecovery.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-fork-usage-limit-early-retry-",
}).pipe(Layer.provide(NodeServices.layer));

const layerVcsProcess = VcsProcess.layer.pipe(Layer.provide(NodeServices.layer));
const layerGitVcsDriverTest = GitVcsDriver.layer.pipe(
  Layer.provide(layerVcsProcess),
  Layer.provide(NodeServices.layer),
);
const layerVcsDriverRegistryTest = VcsDriverRegistry.layer.pipe(
  Layer.provide(layerVcsProcess),
  Layer.provide(layerServerConfig),
  Layer.provide(NodeServices.layer),
);
const layerSourceControlProviderRegistryTest = SourceControlProviderRegistry.layer.pipe(
  Layer.provide(SourceControlBuiltInDrivers.layer),
  Layer.provide(ServerSourceControlHost.layer),
  Layer.provide(layerVcsDriverRegistryTest),
  Layer.provide(layerVcsProcess),
  Layer.provide(layerGitVcsDriverTest),
  Layer.provide(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(FeatureFlags.layer),
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(ProcessRunner.layer),
  Layer.provide(NodeCrypto.layer),
  Layer.provide(NodeServices.layer),
);

const layerProjectSetupScriptRunnerNoScript = Layer.succeed(
  ProjectSetupScriptRunner.ProjectSetupScriptRunner,
  {
    runForThread: () => Effect.succeed({ status: "no-script" }),
  },
);

const layerWorkspacePathsNoop = Layer.succeed(WorkspacePaths.WorkspacePaths, {
  normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
  resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
    Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
});

const layerProjectEnrichmentNoop = Layer.succeed(
  ProjectEnrichmentService.ProjectEnrichmentService,
  {
    peek: () =>
      Effect.succeed({
        repositoryIdentity: null,
        faviconPath: null,
        repositoryIdentityResolved: false,
      }),
    request: () => Effect.void,
    readRepositoryIdentity: () => Effect.succeed(null),
    getAvailable: () =>
      Effect.succeed({
        repositoryIdentity: null,
        faviconPath: null,
        repositoryIdentityResolved: false,
      }),
    invalidate: () => Effect.void,
    refreshRepositoryIdentity: () => Effect.void,
    subscribeChanges: Effect.never,
  },
);

const layerPlatformTest = Layer.mergeAll(
  layerProjectSetupScriptRunnerNoScript,
  layerSourceControlProviderRegistryTest,
  layerGitVcsDriverTest,
  layerVcsDriverRegistryTest,
  layerProjectEnrichmentNoop,
  layerWorkspacePathsNoop,
  FeatureFlags.layer,
  FetchHttpClient.layer,
  WorktreeSetupTracker.layer,
  ProjectCloneTracker.layer.pipe(
    Layer.provide(
      SourceControlRepositoryService.layer.pipe(
        Layer.provide(layerGitVcsDriverTest),
        Layer.provide(layerSourceControlProviderRegistryTest),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provide(layerServerConfig),
);

const layerCheckpointStoreTest = CheckpointStore.layer.pipe(
  Layer.provide(layerVcsDriverRegistryTest),
);

const driver = ProviderDriverKind.make("codex");
const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by usage-limit early retry tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: {
    driverKind: driver,
    continuationKey: "codex:test",
  },
  displayName: "Codex test",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter,
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;

const layerTestProviderInstanceRegistry = Layer.merge(
  ModelManifest.layerTest,
  Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getInstance: (instanceId) =>
      Effect.succeed(instanceId === providerInstance.instanceId ? providerInstance : undefined),
    listInstances: Effect.succeed([providerInstance]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.never,
  }),
);

const layerProjectServiceTest = RuntimeLayer.layerProjectService.pipe(
  Layer.provide(layerProjectEnrichmentNoop),
  Layer.provide(layerWorkspacePathsNoop),
  Layer.provide(layerGitVcsDriverTest),
);

const layerGitWorkflowTest = Layer.merge(
  GitWorkflow.layerGitOnly.pipe(
    Layer.provide(layerGitVcsDriverTest),
    Layer.provide(layerVcsDriverRegistryTest),
    Layer.provide(NodeServices.layer),
  ),
  layerNoTaskFolders,
);

const layerTest = Layer.mergeAll(
  RuntimeLayer.layer,
  RuntimeLayer.layerEventSink,
  ProjectStore.layer,
  ProjectionStore.layer,
  EffectOutbox.layer,
  ThreadCommandExecutor.layer,
).pipe(
  Layer.provide(layerGitWorkflowTest),
  Layer.provide(layerProjectServiceTest),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(layerCheckpointStoreTest),
  Layer.provide(layerServerConfig),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provide(layerTestProviderInstanceRegistry),
  Layer.provide(layerPlatformTest),
);

const seedProject = (input: {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly defaultModelSelection: ModelSelection | null;
  readonly createdAt: string;
}) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`seed:${input.projectId}`),
      aggregateKind: "project",
      aggregateId: input.projectId,
      occurredAt: input.createdAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: input.projectId,
        title: input.title,
        workspaceRoot: input.workspaceRoot,
        defaultModelSelection: input.defaultModelSelection,
        scripts: [],
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      },
    }),
  );

it.layer(layerTest)("usage-limit early retry", (it) => {
  it.effect("retries a usage-limited thread 2 and 30 minutes after the limit", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const events = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("recovery:early-retry");
      const projectId = ProjectId.make("recovery:project:early-retry");
      yield* seedProject({
        projectId,
        title: "Recovery project",
        workspaceRoot: process.cwd(),
        defaultModelSelection: modelSelection,
        createdAt: DateTime.formatIso(yield* DateTime.now),
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("recovery:create:early-retry"),
        threadId,
        projectId,
        title: "Limited thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("recovery:message:early-retry"),
        threadId,
        messageId: MessageId.make("recovery:message:early-retry"),
        text: "Work on this.",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const run = projection.runs[0]!;
      const now = yield* DateTime.now;
      const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 60 }));
      yield* events.write({
        commandId: CommandId.make("recovery:failure:early-retry"),
        events: [
          {
            id: EventId.make("recovery:run:early-retry"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...run, status: "failed", completedAt: now },
          },
          {
            id: EventId.make("recovery:error:early-retry"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("recovery:error:early-retry"),
              type: "error",
              threadId,
              runId: run.id,
              nodeId: run.rootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "failed",
              title: "Usage limit reached",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: {
                class: "usage_limit",
                message: "Plan limit reached.",
                code: "usageLimitExceeded",
                retryable: null,
                resetAt,
              },
            },
          },
        ],
      });
      const shell = (yield* orchestrator.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      )!;
      const arm = earlyLimitRecoveryCommand(shell, true, DateTime.toEpochMillis(now), false);
      assert(arm?.type === "thread.metadata.update" && arm.limitRecovery != null);
      yield* orchestrator.autoArmLimitRecovery({
        commandId: arm.commandId,
        threadId,
        limitRecovery: arm.limitRecovery,
      });
      const sweep = Effect.gen(function* () {
        const currentNow = yield* DateTime.now;
        // Only this thread chose auto-resume; the global setting is off.
        const candidates = yield* projections.getLimitRecoveryCandidates({
          now: currentNow,
          autoResume: false,
          snooze: false,
          includePendingResumes: true,
        });
        const candidate = candidates.find((row) => row.id === threadId)!;
        return earlyLimitRecoveryCommand(candidate, false, DateTime.toEpochMillis(currentNow));
      });
      yield* TestClock.adjust("1 minute");
      assert.isNull(yield* sweep);
      yield* TestClock.adjust("1 minute");
      const retry = yield* sweep;
      assert(retry?.type === "message.dispatch");
      assert.isTrue(retry.messageId.startsWith("limit-retry:0:"));
      yield* orchestrator.dispatch(retry);
      const retryRun = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
      const failedAt = yield* DateTime.now;
      yield* events.write({
        events: [
          {
            id: EventId.make("recovery:retry-failed:early-retry"),
            type: "run.updated",
            threadId,
            occurredAt: failedAt,
            payload: { ...retryRun, status: "failed", completedAt: failedAt },
          },
          {
            id: EventId.make("recovery:retry-error:early-retry"),
            type: "turn-item.updated",
            threadId,
            occurredAt: failedAt,
            payload: {
              id: TurnItemId.make("recovery:retry-error:early-retry"),
              type: "error",
              threadId,
              runId: retryRun.id,
              nodeId: retryRun.rootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 3,
              status: "failed",
              title: "Usage limit reached",
              startedAt: failedAt,
              completedAt: failedAt,
              updatedAt: failedAt,
              failure: {
                class: "usage_limit",
                message: "Plan limit reached.",
                code: "usageLimitExceeded",
                retryable: null,
                resetAt,
              },
            },
          },
        ],
      });
      const rearm = yield* sweep;
      assert(rearm?.type === "thread.metadata.update" && rearm.limitRecovery != null);
      assert.isTrue(rearm.limitRecovery.autoResume);
      yield* orchestrator.autoArmLimitRecovery({
        commandId: rearm.commandId,
        threadId,
        limitRecovery: rearm.limitRecovery,
      });
      yield* TestClock.adjust("27 minutes");
      assert.isNull(yield* sweep);
      yield* TestClock.adjust("1 minute");
      const secondRetry = yield* sweep;
      assert(secondRetry?.type === "message.dispatch");
      assert.isTrue(secondRetry.messageId.startsWith("limit-retry:1:"));
      yield* orchestrator.dispatch(secondRetry);
      assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 3);
    }),
  );

  it.effect(
    "preserves the original future reset when early retries are refused without a reset time",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const events = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("recovery:early-retry-missing-reset");
        const projectId = ProjectId.make("recovery:project:early-retry-missing-reset");
        yield* seedProject({
          projectId,
          title: "Recovery project",
          workspaceRoot: process.cwd(),
          defaultModelSelection: modelSelection,
          createdAt: DateTime.formatIso(yield* DateTime.now),
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("recovery:create:missing-reset"),
          threadId,
          projectId,
          title: "Limited thread",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("recovery:message:missing-reset"),
          threadId,
          messageId: MessageId.make("recovery:message:missing-reset"),
          text: "Work on this.",
          attachments: [],
          dispatchMode: { type: "defer_start" },
          createdBy: "user",
          creationSource: "web",
        });
        const failRun = (
          run: (typeof projection)["runs"][number],
          resetAt: string | null,
          ordinal: number,
        ) =>
          Effect.gen(function* () {
            const failedAt = yield* DateTime.now;
            yield* events.write({
              events: [
                {
                  id: EventId.make(`recovery:missing-reset:run:${run.id}`),
                  type: "run.updated",
                  threadId,
                  runId: run.id,
                  occurredAt: failedAt,
                  payload: { ...run, status: "failed", startedAt: failedAt, completedAt: failedAt },
                },
                {
                  id: EventId.make(`recovery:missing-reset:error:${run.id}`),
                  type: "turn-item.updated",
                  threadId,
                  occurredAt: failedAt,
                  payload: {
                    id: TurnItemId.make(`recovery:missing-reset:error:${run.id}`),
                    type: "error",
                    threadId,
                    runId: run.id,
                    nodeId: run.rootNodeId,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal,
                    status: "failed",
                    title: "Usage limit reached",
                    startedAt: failedAt,
                    completedAt: failedAt,
                    updatedAt: failedAt,
                    failure: {
                      class: "usage_limit",
                      message: "Plan limit reached.",
                      code: "usageLimitExceeded",
                      retryable: null,
                      resetAt,
                    },
                  },
                },
              ],
            });
          });
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const initialRun = projection.runs[0]!;
        const start = yield* DateTime.now;
        const resetAt = DateTime.formatIso(DateTime.add(start, { minutes: 60 }));
        yield* failRun(initialRun, resetAt, 2);

        const sweep = Effect.gen(function* () {
          const currentNow = yield* DateTime.now;
          const candidates = yield* projections.getLimitRecoveryCandidates({
            now: currentNow,
            autoResume: false,
            snooze: false,
            includePendingResumes: true,
          });
          const candidate = candidates.find((row) => row.id === threadId);
          return candidate === undefined
            ? null
            : earlyLimitRecoveryCommand(candidate, false, DateTime.toEpochMillis(currentNow));
        });

        const shell = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        )!;
        const arm = earlyLimitRecoveryCommand(shell, true, DateTime.toEpochMillis(start), false);
        assert(arm?.type === "thread.metadata.update" && arm.limitRecovery != null);
        yield* orchestrator.autoArmLimitRecovery({
          commandId: arm.commandId,
          threadId,
          limitRecovery: arm.limitRecovery,
        });

        // Early retry 0 at +2m fails without a reset time: original +60m reset stays armed.
        yield* TestClock.adjust("2 minutes");
        const firstRetry = yield* sweep;
        assert(firstRetry?.type === "message.dispatch");
        assert.isTrue(firstRetry.messageId.startsWith("limit-retry:0:"));
        yield* orchestrator.dispatch(firstRetry);
        const firstRetryRun = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
        yield* failRun(firstRetryRun, null, 3);

        const rearmAfterFirst = yield* sweep;
        assert(
          rearmAfterFirst?.type === "thread.metadata.update" &&
            rearmAfterFirst.limitRecovery != null,
        );
        assert.equal(rearmAfterFirst.limitRecovery.runId, firstRetryRun.id);
        assert.equal(rearmAfterFirst.limitRecovery.resetAt, resetAt);
        assert.isTrue(rearmAfterFirst.limitRecovery.autoResume);
        yield* orchestrator.autoArmLimitRecovery({
          commandId: rearmAfterFirst.commandId,
          threadId,
          limitRecovery: rearmAfterFirst.limitRecovery,
        });

        // No 2/5/15m refused-continuation retry storm before +30m.
        yield* TestClock.adjust("27 minutes");
        assert.isNull(yield* sweep);

        // Early retry 1 at +30m also fails without a reset time: still waits for +60m.
        yield* TestClock.adjust("1 minute");
        const secondRetry = yield* sweep;
        assert(secondRetry?.type === "message.dispatch");
        assert.isTrue(secondRetry.messageId.startsWith("limit-retry:1:"));
        yield* orchestrator.dispatch(secondRetry);
        const secondRetryRun = (yield* orchestrator.getThreadProjection(threadId)).runs[2]!;
        yield* failRun(secondRetryRun, null, 4);

        const rearmAfterSecond = yield* sweep;
        assert(
          rearmAfterSecond?.type === "thread.metadata.update" &&
            rearmAfterSecond.limitRecovery != null,
        );
        assert.equal(rearmAfterSecond.limitRecovery.runId, secondRetryRun.id);
        assert.equal(rearmAfterSecond.limitRecovery.resetAt, resetAt);
        assert.isTrue(rearmAfterSecond.limitRecovery.autoResume);
        yield* orchestrator.autoArmLimitRecovery({
          commandId: rearmAfterSecond.commandId,
          threadId,
          limitRecovery: rearmAfterSecond.limitRecovery,
        });

        // Waits until the original +60m reset and dispatches the real resume.
        yield* TestClock.adjust("29 minutes");
        assert.isNull(yield* sweep);
        yield* TestClock.adjust("1 minute");
        const resume = yield* sweep;
        assert(resume?.type === "message.dispatch");
        assert.isTrue(resume.messageId.startsWith("limit-resume:"));
        yield* orchestrator.dispatch(resume);

        // If the post-reset resume itself is refused without a reset, it still gets all 3 backoffs.
        let postResetRun = (yield* orchestrator.getThreadProjection(threadId)).runs[3]!;
        for (const [index, minutes] of ([2, 5, 15, null] as const).entries()) {
          yield* TestClock.adjust("6 seconds");
          yield* failRun(postResetRun, null, 5 + index);
          const nextArm = yield* sweep;
          if (minutes === null) {
            assert.isNull(nextArm);
            break;
          }
          assert(nextArm?.type === "thread.metadata.update" && nextArm.limitRecovery != null);
          const expectedRetryAt = DateTime.formatIso(
            DateTime.add(yield* DateTime.now, { minutes }),
          );
          assert.equal(nextArm.limitRecovery.resetAt, expectedRetryAt);
          assert.isTrue(nextArm.limitRecovery.autoResume);
          yield* orchestrator.autoArmLimitRecovery({
            commandId: nextArm.commandId,
            threadId,
            limitRecovery: nextArm.limitRecovery,
          });
          yield* TestClock.adjust(`${minutes} minutes`);
          const nextResume = yield* sweep;
          assert(nextResume?.type === "message.dispatch");
          assert.isTrue(nextResume.messageId.startsWith("limit-resume:"));
          yield* orchestrator.dispatch(nextResume);
          const runs = (yield* orchestrator.getThreadProjection(threadId)).runs;
          postResetRun = runs.at(-1)!;
        }
      }),
  );

  it.effect(
    "preserves per-thread auto-resume after upgrading with a pre-reset limit-resume backoff",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const events = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const start = yield* DateTime.now;
        const resetAt = DateTime.formatIso(DateTime.add(start, { minutes: 60 }));

        const seedUpgradeThread = (
          suffix: string,
          savedRecovery: "armed-resume" | "armed-parent" | "disarmed-resume",
        ) =>
          Effect.gen(function* () {
            const threadId = ThreadId.make(`recovery:upgrade-backoff:${suffix}`);
            const projectId = ProjectId.make(`recovery:project:upgrade-backoff:${suffix}`);
            yield* seedProject({
              projectId,
              title: "Recovery project",
              workspaceRoot: process.cwd(),
              defaultModelSelection: modelSelection,
              createdAt: DateTime.formatIso(start),
            });
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`recovery:create:upgrade-backoff:${suffix}`),
              threadId,
              projectId,
              title: "Upgraded limited thread",
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            const r0 = RunId.make(`run:upgrade-backoff:${suffix}:0`);
            const r1 = RunId.make(`run:upgrade-backoff:${suffix}:1`);
            const r2 = RunId.make(`run:upgrade-backoff:${suffix}:2`);
            const r1At = DateTime.add(start, { minutes: 2 });
            const r1Backoff = DateTime.formatIso(DateTime.add(r1At, { minutes: 2 }));
            const r2At = DateTime.add(start, { minutes: 4 });
            const r2Backoff = DateTime.formatIso(DateTime.add(r2At, { minutes: 5 }));
            const thread = (yield* orchestrator.getThreadProjection(threadId)).thread;
            const makeFailedRun = (
              id: RunId,
              ordinal: number,
              userMessageId: MessageId,
              at: DateTime.Utc,
              continuationOf?: RunId,
            ) =>
              makeRun(threadId, id, at, {
                ordinal,
                userMessageId,
                providerInstanceId: modelSelection.instanceId,
                modelSelection,
                status: "failed",
                startedAt: at,
                completedAt: at,
                ...(continuationOf === undefined
                  ? {}
                  : { usageLimitContinuationOfRunId: continuationOf }),
              });
            const makeErrorItem = (
              runId: RunId,
              ordinal: number,
              at: DateTime.Utc,
              itemResetAt: string | null,
            ) => ({
              id: TurnItemId.make(`error:upgrade-backoff:${suffix}:${ordinal}`),
              type: "error" as const,
              threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "failed" as const,
              title: "Usage limit reached",
              startedAt: at,
              completedAt: at,
              updatedAt: at,
              failure: {
                class: "usage_limit" as const,
                message: "Plan limit reached.",
                code: "usageLimitExceeded",
                retryable: null,
                resetAt: itemResetAt,
              },
            });
            const limitRecovery =
              savedRecovery === "armed-parent"
                ? { runId: r1, resetAt: r1Backoff, autoResume: true, snooze: false }
                : {
                    runId: r2,
                    resetAt: r2Backoff,
                    autoResume: savedRecovery === "armed-resume",
                    snooze: false,
                  };
            yield* events.write({
              events: [
                {
                  id: EventId.make(`upgrade-backoff:${suffix}:r0`),
                  type: "run.created",
                  threadId,
                  runId: r0,
                  occurredAt: start,
                  payload: makeFailedRun(
                    r0,
                    1,
                    MessageId.make(`user:upgrade-backoff:${suffix}`),
                    start,
                  ),
                },
                {
                  id: EventId.make(`upgrade-backoff:${suffix}:e0`),
                  type: "turn-item.updated",
                  threadId,
                  runId: r0,
                  occurredAt: start,
                  payload: makeErrorItem(r0, 1, start, resetAt),
                },
                {
                  id: EventId.make(`upgrade-backoff:${suffix}:r1`),
                  type: "run.created",
                  threadId,
                  runId: r1,
                  occurredAt: r1At,
                  payload: makeFailedRun(
                    r1,
                    2,
                    MessageId.make(`limit-retry:0:${threadId}:${r0}`),
                    r1At,
                    r0,
                  ),
                },
                {
                  id: EventId.make(`upgrade-backoff:${suffix}:e1`),
                  type: "turn-item.updated",
                  threadId,
                  runId: r1,
                  occurredAt: r1At,
                  payload: makeErrorItem(r1, 2, r1At, null),
                },
                {
                  id: EventId.make(`upgrade-backoff:${suffix}:r2`),
                  type: "run.created",
                  threadId,
                  runId: r2,
                  occurredAt: r2At,
                  payload: makeFailedRun(
                    r2,
                    3,
                    MessageId.make(`limit-resume:${threadId}:${r1}`),
                    r2At,
                    r1,
                  ),
                },
                {
                  id: EventId.make(`upgrade-backoff:${suffix}:e2`),
                  type: "turn-item.updated",
                  threadId,
                  runId: r2,
                  occurredAt: r2At,
                  payload: makeErrorItem(r2, 3, r2At, null),
                },
                {
                  id: EventId.make(`upgrade-backoff:${suffix}:meta`),
                  type: "thread.metadata-updated",
                  threadId,
                  occurredAt: r2At,
                  payload: { ...thread, limitRecovery, updatedAt: r2At },
                },
              ],
            });
            return { threadId, r2 };
          });

        const armed = yield* seedUpgradeThread("armed", "armed-resume");
        const unarmed = yield* seedUpgradeThread("unarmed", "armed-parent");
        const disarmed = yield* seedUpgradeThread("disarmed", "disarmed-resume");

        // Advance to +5m: still before the +9m old backoff and well before the +60m reset.
        yield* TestClock.adjust("5 minutes");

        const sweepFor = (threadId: ThreadId) =>
          Effect.gen(function* () {
            const currentNow = yield* DateTime.now;
            const candidates = yield* projections.getLimitRecoveryCandidates({
              now: currentNow,
              autoResume: false,
              snooze: false,
              includePendingResumes: true,
            });
            const candidate = candidates.find((row) => row.id === threadId);
            return candidate === undefined
              ? null
              : earlyLimitRecoveryCommand(candidate, false, DateTime.toEpochMillis(currentNow));
          });

        assert.isNull(yield* sweepFor(disarmed.threadId));

        for (const entry of [armed, unarmed]) {
          const rearm = yield* sweepFor(entry.threadId);
          assert(rearm?.type === "thread.metadata.update" && rearm.limitRecovery != null);
          assert.equal(rearm.limitRecovery.runId, entry.r2);
          assert.equal(rearm.limitRecovery.resetAt, resetAt);
          assert.isTrue(rearm.limitRecovery.autoResume);
          yield* orchestrator.autoArmLimitRecovery({
            commandId: rearm.commandId,
            threadId: entry.threadId,
            limitRecovery: rearm.limitRecovery,
          });
        }

        // After re-arming with the inherited +60m reset, normal early retry resumes at +6m (+2m after r2).
        yield* TestClock.adjust("1 minute");
        for (const entry of [armed, unarmed]) {
          const retry = yield* sweepFor(entry.threadId);
          assert(retry?.type === "message.dispatch");
          assert.isTrue(retry.messageId.startsWith("limit-retry:0:"));
          yield* orchestrator.dispatch(retry);
        }
      }),
  );

  it.effect(
    "preserves post-reset backoffs after an existing four-retry chain plus two early retries",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const events = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("recovery:long-upgrade-chain");
        const projectId = ProjectId.make("recovery:project:long-upgrade-chain");
        const start = yield* DateTime.now;
        const resetAt = DateTime.formatIso(DateTime.add(start, { minutes: 60 }));

        yield* seedProject({
          projectId,
          title: "Recovery project",
          workspaceRoot: process.cwd(),
          defaultModelSelection: modelSelection,
          createdAt: DateTime.formatIso(start),
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("recovery:create:long-upgrade-chain"),
          threadId,
          projectId,
          title: "Long retry chain thread",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });

        // Old server exhausted 4 pre-reset retries before the +60m reset:
        // r0 (0m, resetAt=+60m) -> r1 (limit-retry:0, +2m) -> r2 (+4m) -> r3 (+9m) -> r4 (+24m).
        const seeded = [
          { offsetMinutes: 0, message: `user:long-upgrade`, resetAt },
          { offsetMinutes: 2, message: `limit-retry:0:${threadId}:r0`, resetAt: null },
          { offsetMinutes: 4, message: `limit-resume:${threadId}:r1`, resetAt: null },
          { offsetMinutes: 9, message: `limit-resume:${threadId}:r2`, resetAt: null },
          { offsetMinutes: 24, message: `limit-resume:${threadId}:r3`, resetAt: null },
        ] as const;
        const seededRuns = seeded.map((_, index) => RunId.make(`run:long-upgrade:${index}`));
        yield* events.write({
          events: seeded.flatMap((entry, index) => {
            const at = DateTime.add(start, { minutes: entry.offsetMinutes });
            const runId = seededRuns[index]!;
            const continuationOf = index === 0 ? undefined : seededRuns[index - 1]!;
            return [
              {
                id: EventId.make(`long-upgrade:run:${index}`),
                type: "run.created" as const,
                threadId,
                runId,
                occurredAt: at,
                payload: makeRun(threadId, runId, at, {
                  ordinal: index + 1,
                  userMessageId: MessageId.make(entry.message),
                  providerInstanceId: modelSelection.instanceId,
                  modelSelection,
                  status: "failed",
                  startedAt: at,
                  completedAt: at,
                  ...(continuationOf === undefined
                    ? {}
                    : { usageLimitContinuationOfRunId: continuationOf }),
                }),
              },
              {
                id: EventId.make(`long-upgrade:error:${index}`),
                type: "turn-item.updated" as const,
                threadId,
                runId,
                occurredAt: at,
                payload: {
                  id: TurnItemId.make(`error:long-upgrade:${index}`),
                  type: "error" as const,
                  threadId,
                  runId,
                  nodeId: null,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: index + 1,
                  status: "failed" as const,
                  title: "Usage limit reached",
                  startedAt: at,
                  completedAt: at,
                  updatedAt: at,
                  failure: {
                    class: "usage_limit" as const,
                    message: "Plan limit reached.",
                    code: "usageLimitExceeded",
                    retryable: null,
                    resetAt: entry.resetAt,
                  },
                },
              },
            ];
          }),
        });

        const failRun = (run: ReturnType<typeof makeRun>, ordinal: number) =>
          Effect.gen(function* () {
            const failedAt = yield* DateTime.now;
            yield* events.write({
              events: [
                {
                  id: EventId.make(`long-upgrade:fail-run:${run.id}`),
                  type: "run.updated",
                  threadId,
                  runId: run.id,
                  occurredAt: failedAt,
                  payload: { ...run, status: "failed", startedAt: failedAt, completedAt: failedAt },
                },
                {
                  id: EventId.make(`long-upgrade:fail-error:${run.id}`),
                  type: "turn-item.updated",
                  threadId,
                  runId: run.id,
                  occurredAt: failedAt,
                  payload: {
                    id: TurnItemId.make(`error:long-upgrade:fail:${run.id}`),
                    type: "error",
                    threadId,
                    runId: run.id,
                    nodeId: run.rootNodeId,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal,
                    status: "failed",
                    title: "Usage limit reached",
                    startedAt: failedAt,
                    completedAt: failedAt,
                    updatedAt: failedAt,
                    failure: {
                      class: "usage_limit",
                      message: "Plan limit reached.",
                      code: "usageLimitExceeded",
                      retryable: null,
                      resetAt: null,
                    },
                  },
                },
              ],
            });
          });

        const sweep = Effect.gen(function* () {
          const currentNow = yield* DateTime.now;
          const candidates = yield* projections.getLimitRecoveryCandidates({
            now: currentNow,
            autoResume: true,
            snooze: false,
            includePendingResumes: true,
          });
          const candidate = candidates.find((row) => row.id === threadId);
          return candidate === undefined
            ? null
            : earlyLimitRecoveryCommand(candidate, true, DateTime.toEpochMillis(currentNow));
        });

        // Advance to +24m where r4 failed, then global auto-resume arms r4 for the original +60m reset.
        yield* TestClock.adjust("24 minutes");
        const armR4 = yield* sweep;
        assert(armR4?.type === "thread.metadata.update" && armR4.limitRecovery != null);
        assert.equal(armR4.limitRecovery.resetAt, resetAt);
        yield* orchestrator.autoArmLimitRecovery({
          commandId: armR4.commandId,
          threadId,
          limitRecovery: armR4.limitRecovery,
        });

        // Global auto-resume schedules early retry 0 at +26m (r5) and early retry 1 at +54m (r6).
        yield* TestClock.adjust("2 minutes");
        const retry0 = yield* sweep;
        assert(retry0?.type === "message.dispatch");
        assert.isTrue(retry0.messageId.startsWith("limit-retry:0:"));
        yield* orchestrator.dispatch(retry0);
        const r5 = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        yield* failRun(r5, 6);
        const armR5 = yield* sweep;
        assert(armR5?.type === "thread.metadata.update" && armR5.limitRecovery != null);
        assert.equal(armR5.limitRecovery.resetAt, resetAt);
        yield* orchestrator.autoArmLimitRecovery({
          commandId: armR5.commandId,
          threadId,
          limitRecovery: armR5.limitRecovery,
        });

        yield* TestClock.adjust("28 minutes");
        const retry1 = yield* sweep;
        assert(retry1?.type === "message.dispatch");
        assert.isTrue(retry1.messageId.startsWith("limit-retry:1:"));
        yield* orchestrator.dispatch(retry1);
        const r6 = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        yield* failRun(r6, 7);
        const armR6 = yield* sweep;
        assert(armR6?.type === "thread.metadata.update" && armR6.limitRecovery != null);
        assert.equal(armR6.limitRecovery.resetAt, resetAt);
        yield* orchestrator.autoArmLimitRecovery({
          commandId: armR6.commandId,
          threadId,
          limitRecovery: armR6.limitRecovery,
        });

        // At +60m, resume at reset (r7, 7 ancestors). Refusals at and after reset must still get all 3 backoffs.
        yield* TestClock.adjust("6 minutes");
        const resumeAtReset = yield* sweep;
        assert(resumeAtReset?.type === "message.dispatch");
        assert.isTrue(resumeAtReset.messageId.startsWith("limit-resume:"));
        yield* orchestrator.dispatch(resumeAtReset);

        let postResetRun = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        for (const [index, minutes] of ([2, 5, 15, null] as const).entries()) {
          yield* TestClock.adjust("6 seconds");
          yield* failRun(postResetRun, 8 + index);
          const nextArm = yield* sweep;
          if (minutes === null) {
            assert.isNull(nextArm);
            break;
          }
          assert(nextArm?.type === "thread.metadata.update" && nextArm.limitRecovery != null);
          const expectedRetryAt = DateTime.formatIso(
            DateTime.add(yield* DateTime.now, { minutes }),
          );
          assert.equal(nextArm.limitRecovery.resetAt, expectedRetryAt);
          yield* orchestrator.autoArmLimitRecovery({
            commandId: nextArm.commandId,
            threadId,
            limitRecovery: nextArm.limitRecovery,
          });
          yield* TestClock.adjust(`${minutes} minutes`);
          const nextResume = yield* sweep;
          assert(nextResume?.type === "message.dispatch");
          assert.isTrue(nextResume.messageId.startsWith("limit-resume:"));
          yield* orchestrator.dispatch(nextResume);
          postResetRun = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        }
      }),
  );
});

it.each([
  ["user-message", 1, null],
  ["user-message", 2, "limit-retry:0"],
  ["user-message", 300, "limit-resume"],
  ["limit-retry:0:thread:run", 27, null],
  ["limit-retry:0:thread:run", 28, "limit-retry:1"],
  ["limit-retry:0:thread:run", 300, "limit-resume"],
  ["limit-retry:1:thread:run", 299, null],
  ["limit-retry:1:thread:run", 300, "limit-resume"],
  ["limit-resume:thread:run", 2, "limit-retry:0"],
] as const)(
  "a run from %s limited at 09:00 retries at +%i minutes: %s",
  (message, minutes, kind) => {
    const failedAt = DateTime.makeUnsafe("2026-07-01T09:00:00.000Z");
    const resetAt = "2026-07-01T14:00:00.000Z";
    const runId = RunId.make("run");
    const command = earlyLimitRecoveryCommand(
      {
        id: ThreadId.make("thread"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        status: "failed",
        lastErrorClass: "usage_limit",
        latestRunId: runId,
        latestRunMessageId: MessageId.make(message),
        latestRunCompletedAt: failedAt,
        usageLimitResetAt: resetAt,
        updatedAt: failedAt,
        archivedAt: null,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: ThreadId.make("thread"),
        },
        settledOverride: null,
        pendingRuntimeRequest: null,
        limitRecovery: { runId, resetAt, autoResume: true },
        snoozedUntil: null,
      },
      true,
      DateTime.toEpochMillis(failedAt) + minutes * 60_000,
    );
    if (kind === null) assert.isNull(command);
    else
      assert.include(
        command?.type === "message.dispatch" ? command.messageId : "",
        `${kind}:thread:`,
      );
  },
);

it("does not schedule +2m early retries when autoResume is disabled", () => {
  const failedAt = DateTime.makeUnsafe("2026-07-01T09:00:00.000Z");
  const resetAt = "2026-07-01T14:00:00.000Z";
  const runId = RunId.make("run");
  const baseThread = {
    id: ThreadId.make("thread"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    status: "failed" as const,
    lastErrorClass: "usage_limit" as const,
    latestRunId: runId,
    latestRunMessageId: MessageId.make("user-message"),
    latestRunCompletedAt: failedAt,
    usageLimitResetAt: resetAt,
    updatedAt: failedAt,
    archivedAt: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make("thread"),
    },
    settledOverride: null,
    pendingRuntimeRequest: null,
    snoozedUntil: null,
  };
  assert.strictEqual(
    nextThreadRetry({
      ...baseThread,
      limitRecovery: { runId, resetAt, autoResume: false },
    }).atMs,
    Infinity,
  );
  assert.strictEqual(
    nextThreadRetry({
      ...baseThread,
      limitRecovery: null,
    }).atMs,
    Infinity,
  );
});

it("does not restart timed early retries after a refill retry is refused with the same reset", () => {
  const failedAt = DateTime.makeUnsafe("2026-07-01T09:00:00.000Z");
  const resetAt = "2026-07-01T14:00:00.000Z";
  const runId = RunId.make("run-refill");
  const thread = {
    id: ThreadId.make("thread"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    status: "failed" as const,
    lastErrorClass: "usage_limit" as const,
    latestRunId: runId,
    latestRunMessageId: MessageId.make("limit-resume:thread:run:1782914400000:legacy:early"),
    latestRunCompletedAt: failedAt,
    refusedContinuationOfRunId: RunId.make("run-source"),
    usageLimitResetAt: resetAt,
    updatedAt: failedAt,
    archivedAt: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make("thread"),
    },
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: { runId, resetAt, autoResume: true },
    snoozedUntil: null,
  };
  assert.deepStrictEqual(nextThreadRetry(thread), {
    atMs: Date.parse(resetAt),
    kind: "limit-resume",
  });
  assert.isNull(
    earlyLimitRecoveryCommand(thread, true, DateTime.toEpochMillis(failedAt) + 2 * 60_000),
  );
  const atReset = earlyLimitRecoveryCommand(thread, true, Date.parse(resetAt));
  assert(atReset?.type === "message.dispatch");
  assert.include(atReset.messageId, "limit-resume:thread:");
});

it("does not advance a workflow step before its reset on a quota refill", () => {
  const failedAt = DateTime.makeUnsafe("2026-07-01T09:00:00.000Z");
  const resetAt = "2026-07-01T14:00:00.000Z";
  const runId = RunId.make("run-workflow");
  const thread = {
    id: ThreadId.make("thread-workflow"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    status: "failed" as const,
    lastErrorClass: "usage_limit" as const,
    latestRunId: runId,
    latestRunMessageId: MessageId.make("user-message"),
    latestRunCompletedAt: failedAt,
    usageLimitResetAt: resetAt,
    updatedAt: failedAt,
    archivedAt: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make("thread-workflow"),
      workflowStep: true,
    },
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: { runId, resetAt, autoResume: true, explicitResume: true },
    snoozedUntil: null,
  };
  const beforeReset = DateTime.toEpochMillis(failedAt) + 30 * 60_000;
  assert.isNull(limitRecoveryCommand(thread, true, beforeReset, false, true));
  const atReset = limitRecoveryCommand(thread, true, Date.parse(resetAt), false, true);
  assert(atReset?.type === "message.dispatch");
  assert.include(atReset.messageId, "limit-resume:thread-workflow:");
});
