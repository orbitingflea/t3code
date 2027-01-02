import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  ContextHandoffId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as GitWorkflow from "../../git/GitWorkflowService.ts";
import * as McpAppModelContext from "../../mcpApps/McpAppModelContext.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as BackgroundCompactionService from "../../orchestration-v2/BackgroundCompactionService.ts";
import * as CheckpointService from "../../orchestration-v2/CheckpointService.ts";
import * as ContextHandoffService from "../../orchestration-v2/ContextHandoffService.ts";
import * as DelegateLaunches from "../../orchestration-v2/DelegateLaunches.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderEventIngestor from "../../orchestration-v2/ProviderEventIngestor.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderTurnStart from "../../orchestration-v2/ProviderTurnStartService.ts";
import { layerNoTaskFolders } from "../../../testkit/ProviderTurnStartFixtures.ts";
import * as RunExecutionService from "../../orchestration-v2/RunExecutionService.ts";
import * as RuntimePolicy from "../../orchestration-v2/RuntimePolicy.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadViewers from "../../orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../../orchestration-v2/TurnItemPositionStore.ts";
import * as PreviewAgentActivity from "../../preview/PreviewAgentActivity.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../../project/ProjectSetupScriptRunner.ts";
import * as ProviderAuthService from "../../provider/ProviderAuthService.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ProviderUsageAnalytics from "../../telemetry/ProviderUsageAnalytics.ts";
import { ThreadWorktreeRestore } from "../../workspace/restoreMissingWorktree.ts";

const isDomainEvent = Schema.is(OrchestrationV2DomainEvent);

it.effect(
  "preserves recovered nativeThreadId on finalizedAttempt when post-recovery startTurn fails",
  () =>
    Effect.gen(function* () {
      const now = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
      const threadId = ThreadId.make("thread-recovered-session");
      const runId = RunId.make("run-recovered-session");
      const rootNodeId = NodeId.make("root-recovered-session");
      const attemptId = RunAttemptId.make("attempt-recovered-session");
      const providerThreadId = ProviderThreadId.make("provider-thread-recovered");
      const providerSessionId = ProviderSessionId.make("provider-session-recovered");
      const instanceId = ProviderInstanceId.make("codex-personal");
      const checkpointScopeId = CheckpointScopeId.make("scope-recovered-session");
      const messageId = MessageId.make("message-recovered-session");
      const oldSessionId = "old-native-session-id";
      const newSessionId = "recovered-session-new";

      const activeProviderThread: OrchestrationV2ThreadProjection["providerThreads"][number] = {
        id: providerThreadId,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: instanceId,
        providerSessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: {
          driver: ProviderDriverKind.make("codex"),
          nativeId: oldSessionId,
          strength: "strong",
        },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 2,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      const replacementThread: OrchestrationV2ThreadProjection["providerThreads"][number] = {
        ...activeProviderThread,
        nativeThreadRef: {
          ...activeProviderThread.nativeThreadRef!,
          nativeId: newSessionId,
        },
      };

      const run: OrchestrationV2ThreadProjection["runs"][number] = {
        id: runId,
        threadId,
        ordinal: 2,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-5.4" },
        providerThreadId,
        userMessageId: messageId,
        rootNodeId,
        activeAttemptId: attemptId,
        status: "starting",
        requestedAt: now,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };

      const previousRunId = RunId.make("previous-run-recovered");
      const previousAttemptId = RunAttemptId.make("previous-attempt-recovered");
      const previousTurnId = ProviderTurnId.make("previous-turn-recovered");

      let projection: OrchestrationV2ThreadProjection = {
        thread: {
          id: threadId,
          activeProviderThreadId: providerThreadId,
          projectId: ProjectId.make("project-recovered-session"),
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        } as OrchestrationV2ThreadProjection["thread"],
        runs: [
          {
            ...run,
            id: previousRunId,
            ordinal: 1,
            activeAttemptId: previousAttemptId,
            status: "completed",
            completedAt: now,
          },
          run,
        ],
        attempts: [
          {
            id: previousAttemptId,
            runId: previousRunId,
            rootNodeId: NodeId.make("previous-root"),
            attemptOrdinal: 1,
            providerInstanceId: instanceId,
            providerThreadId,
            providerTurnId: previousTurnId,
            reason: "initial",
            status: "completed",
            startedAt: now,
            completedAt: now,
          },
          {
            id: attemptId,
            runId,
            rootNodeId,
            attemptOrdinal: 1,
            providerInstanceId: instanceId,
            providerThreadId,
            providerTurnId: null,
            nativeThreadId: oldSessionId,
            reason: "initial",
            status: "pending",
            startedAt: null,
            completedAt: null,
          },
        ],
        nodes: [
          {
            id: rootNodeId,
            threadId,
            runId,
            parentNodeId: null,
            rootNodeId,
            kind: "root_turn",
            status: "pending",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId,
            startedAt: null,
            completedAt: null,
          },
        ],
        providerThreads: [activeProviderThread],
        messages: [
          {
            id: messageId,
            threadId,
            runId,
            nodeId: rootNodeId,
            role: "user",
            text: "Continue after lost session",
            attachments: [],
            streaming: false,
            createdBy: "user",
            creationSource: "web",
            createdAt: now,
            updatedAt: now,
          },
        ],
        checkpointScopes: [
          {
            id: checkpointScopeId,
            threadId,
            runId,
            nodeId: rootNodeId,
            parentScopeId: null,
            providerThreadId,
            kind: "root_run",
            ordinalWithinParent: 0,
            advancesAppRunCount: true,
            cwd: "/tmp/recovered-session",
            createdAt: now,
          },
        ],
        providerSessions: [],
        providerTurns: [
          {
            id: previousTurnId,
            providerThreadId,
            nodeId: NodeId.make("previous-root"),
            runAttemptId: previousAttemptId,
            ordinal: 1,
            nativeTurnRef: null,
            status: "completed",
            startedAt: now,
            completedAt: now,
          },
        ],
        contextHandoffs: [],
        contextTransfers: [],
        turnItems: [],
        visibleTurnItems: [],
        runtimeRequests: [],
        subagents: [],
        plans: [],
        checkpoints: [],
        updatedAt: now,
      };

      const writeIfRunCurrent: EventSink.EventSinkV2["Service"]["writeIfRunCurrent"] = ({
        events: incoming,
        activeAttemptId,
        expectedStatus,
      }) =>
        Effect.sync(() => {
          const current = projection.runs.find((candidate) => candidate.id === runId);
          const committed =
            current !== undefined &&
            current.activeAttemptId === activeAttemptId &&
            current.status === expectedStatus;
          if (committed) {
            for (const event of incoming) {
              expect(isDomainEvent(event)).toBe(true);
              projection = ProjectionStore.applyToProjection(projection, event);
            }
          }
          return { committed, storedEvents: [] };
        });

      const write: EventSink.EventSinkV2["Service"]["write"] = ({
        events: incoming,
      }: {
        readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
      }) =>
        Effect.sync(() => {
          for (const event of incoming) {
            projection = ProjectionStore.applyToProjection(projection, event);
          }
          return [];
        });

      let startCalls = 0;
      const providerSession = {
        id: providerSessionId,
        driver: activeProviderThread.driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: "/tmp/recovered-session",
        model: null,
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };

      const delegateLaunchesLayer = DelegateLaunches.layer.pipe(
        Layer.provide(
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            getInstance: () => Effect.undefined,
          }),
        ),
      );

      const executionLayer = RunExecutionService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            delegateLaunchesLayer,
            McpAppModelContext.layerEmpty,
            PreviewAgentActivity.layer,
            Layer.mock(CheckpointService.CheckpointServiceV2)({
              captureBaseline: () => Effect.void,
            }),
            Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({
              allocate: () => Effect.succeed(1),
            }),
            Layer.mock(EventSink.EventSinkV2)({
              consumeProviderEvents: (source, process, after) =>
                source.pipe(
                  Stream.mapEffect((event) => process(event).pipe(Effect.andThen(after))),
                  Stream.takeUntil(Boolean),
                  Stream.runDrain,
                ),
              flushProviderEvents: () => Effect.void,
              writeIfRunCurrent,
            }),
            IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
            ThreadCommandExecutor.layer,
            ThreadViewers.layer,
            Layer.mock(ProviderEventIngestor.ProviderEventIngestorV2)({
              ingestNormalized: () => Effect.succeed([]),
            }),
            NodeServices.layer,
            ServerSettings.layerTest(),
          ),
        ),
      );

      const worktreeLocationLayer = Layer.mergeAll(
        Path.layer,
        NodeCrypto.layer,
        Layer.mock(ServerConfig.ServerConfig)({
          worktreesDir: "/tmp/provider-turn-start-worktrees",
          worktreeCheckoutCacheDir: "/tmp/provider-turn-start-caches/worktree-checkouts",
          stateDir: "/tmp/provider-turn-start-state",
        } as ServerConfig.ServerConfig["Service"]),
        ServerSettings.layerTest(),
      );

      const turnStartLayer = ProviderTurnStart.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({
              prepareProviderHandoff: (handoff) =>
                Effect.succeed({
                  ...handoff,
                  id: ContextHandoffId.make("recovery-handoff"),
                  createdByProviderInstanceId: handoff.toProviderInstanceId,
                  status: "ready" as const,
                  summaryMessageId: null,
                  summaryText: "RECOVERED",
                  updatedAt: handoff.createdAt,
                }),
            }),
            Layer.mock(EventSink.EventSinkV2)({ writeIfRunCurrent, write }),
            BackgroundCompactionService.layer,
            delegateLaunchesLayer,
            IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
            Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({
              allocate: () => Effect.succeed(1),
            }),
            Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
              runForThread: () => Effect.succeed({ status: "no-script" }),
            }),
            Layer.mock(ThreadWorktreeRestore)({
              markSetupPending: () => Effect.void,
              setupDone: () => Effect.void,
              runSetupOnce: (_worktreePath, setup) => setup,
              pendingSetup: () => Effect.undefined,
            }),
            worktreeLocationLayer,
            layerNoTaskFolders,
            FileSystem.layerNoop({ exists: () => Effect.succeed(true) }),
            Layer.mock(GitWorkflow.GitWorkflowService)({
              repositoryRoot: () => Effect.succeed(null),
              pruneWorktrees: () => Effect.void,
              listLocalBranchNames: () => Effect.succeed([]),
              createWorktree: () => Effect.succeed({} as never),
              updateWorktreeSubmodules: () => Effect.void,
            }),
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeedSome({
                  workspaceRoot: "/tmp/recovered-project",
                  trackedFolders: [],
                } as never),
            }),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              get: () =>
                Effect.succeedSome({
                  workspaceRoot: "/tmp/recovered-project",
                  trackedFolders: [],
                } as never),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getForkSourceRunIds: () => Effect.succeed([]),
              getInheritedBackgroundTurnItems: () => Effect.succeed([]),
              getThread: () => Effect.succeed(projection.thread),
              getThreadRecords: () => Effect.succeed({ ...projection, backgroundJobs: [] }),
              getTurnStartContext: () =>
                Effect.succeed({
                  ...projection,
                  omittedCompletedRuns: false,
                  hasConversation: true,
                  routableSubagents: [],
                }),
              getTurnItem: () => Effect.succeed(null),
              getNodeErrorItems: () => Effect.succeed([]),
              getProviderWakeUpIds: () => Effect.succeed(new Set()),
              getRunMessage: () => Effect.undefined,
              getRuntimeRecoveryProjection: () =>
                Effect.succeed({
                  ...projection,
                  hasConversation: true,
                }),
              getRun: (_threadId, id) =>
                Effect.succeed(projection.runs.find((candidate) => candidate.id === id)),
              getProviderSwitchHistory: () => Effect.succeed([]),
              getTurnStartHistory: () => Effect.succeed([]),
              sumTurnStartHistory: () => Effect.succeed(0),
            }),
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              open: () =>
                Effect.succeed({
                  driver: activeProviderThread.driver,
                  providerSession,
                  events: Stream.never,
                  ensureThread: (threadInput: { readonly forceNewNativeThread?: boolean }) =>
                    Effect.succeed(
                      threadInput.forceNewNativeThread ? replacementThread : activeProviderThread,
                    ),
                  resumeThread: () => Effect.succeed(activeProviderThread),
                  startTurn: (turnInput: ProviderAdapter.ProviderAdapterTurnInput) =>
                    Effect.gen(function* () {
                      startCalls += 1;
                      if (startCalls === 1) {
                        return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                          driver: activeProviderThread.driver,
                          threadId: run.threadId,
                          providerThreadId: turnInput.providerThread.id,
                          runId: run.id,
                          cause: { _tag: "AcpTransportError", detail: "session gone" },
                        });
                      }
                      return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                        driver: activeProviderThread.driver,
                        threadId: run.threadId,
                        providerThreadId: turnInput.providerThread.id,
                        runId: run.id,
                        cause: "post-recovery start refused",
                        refusedBeforePrompt: true,
                      });
                    }),
                } as never),
              get: () =>
                Effect.succeedSome({
                  driver: activeProviderThread.driver,
                  providerSessionId,
                  interruptTurn: () => Effect.void,
                } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime),
              holdForTurnStart: (_input, effect) => effect,
            }),
            Layer.mock(ProviderAuthService.ProviderAuthService)({
              tryHandlePromptCommand: () => Effect.succeed(false),
            }),
            Layer.mock(RunExecutionService.RunExecutionServiceV2)({
              startRootRun: (input) =>
                Effect.gen(function* () {
                  const execution = yield* RunExecutionService.RunExecutionServiceV2;
                  yield* execution.startRootRun(input);
                }).pipe(Effect.provide(executionLayer.pipe(Layer.orDie))),
              forkBaseline: () => Effect.succeed(Effect.void),
            }),
            Layer.succeed(ProviderUsageAnalytics.ProviderTurnAnalytics, {
              runStarted: () => Effect.void,
              turnCompleted: () => Effect.void,
              runSettled: () => Effect.void,
            }),
            Layer.mock(RuntimePolicy.RuntimePolicyV2)({
              resolve: ({ thread }) =>
                Effect.succeed({
                  cwd: thread.worktreePath ?? "/tmp/recovered-session",
                  runtimeMode: thread.runtimeMode,
                } as never),
            }),
          ),
        ),
      );

      // Attempt 1 fails with AcpTransportError -> recoverLostNativeSession commits newSessionId
      // and updates latestProviderThread via onRecovered before post-recovery startTurn fails ->
      // writeFinalRunEvents must finalize the attempt with newSessionId (never reverting to oldSessionId).
      const startResult = yield* Effect.gen(function* () {
        yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({ threadId, runId });
      }).pipe(Effect.provide(turnStartLayer), Effect.result);

      expect(startResult._tag).toBe("Success");
      expect(startCalls).toBe(2);
      const finalizedAttempt = projection.attempts.find(
        (candidate) => candidate.id === run.activeAttemptId,
      );
      expect(finalizedAttempt?.status).toBe("failed");
      expect(finalizedAttempt?.nativeThreadId).toBe(newSessionId);
    }),
);
