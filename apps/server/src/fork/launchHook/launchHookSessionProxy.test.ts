import {
  MessageId,
  NodeId,
  PositiveInt,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as RunExecutionService from "../../orchestration-v2/RunExecutionService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AntigravityAccountSwitchRecoveryWorker from "../antigravityAccountSwitchRecovery/AntigravityAccountSwitchRecoveryWorker.ts";
import {
  LAUNCH_HOOK_ENV,
  LaunchHookNoAvailableAccountError,
  type LaunchHookPreparedSession,
} from "./launchHook.ts";
import {
  MAX_LAUNCH_HOOK_ROLLOVERS_PER_TURN,
  openSessionWithLaunchHookRollover,
  type OpenSessionWithLaunchHookRolloverOptions,
} from "./launchHookSessionProxy.ts";
import {
  makeLaunchHookCoordinator,
  type LaunchHookCoordinator,
  type LaunchHookRestartRequiredEvent,
} from "./launchHookWatch.ts";

const NOW = DateTime.makeUnsafe("2026-12-06T12:00:00.000Z");

function makeAppThread(
  threadId: ThreadId,
  instanceId: ProviderInstanceId,
): OrchestrationV2AppThread {
  return {
    id: threadId,
    projectId: ProjectId.make("proj-rollover"),
    title: "Rollover test thread",
    tags: [],
    modelSelection: { instanceId, model: "test-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    archivedAt: null,
    deletedAt: null,
    activeRunId: null,
    activeProviderThreadId: null,
    latestCheckpointId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
      sideChat: false,
    },
    createdAt: NOW,
    updatedAt: NOW,
  } as unknown as OrchestrationV2AppThread;
}

function makeProviderSession(
  driver: ProviderDriverKind,
  instanceId: ProviderInstanceId,
  providerSessionId: ProviderSessionId,
): OrchestrationV2ProviderSession {
  return {
    id: providerSessionId,
    driver,
    providerInstanceId: instanceId,
    status: "ready",
    capabilities: {
      driver,
      sessions: {
        supportsMultipleProviderThreadsPerSession: false,
        supportsResume: true,
        supportsFork: true,
        supportsRollback: false,
        supportsCompaction: true,
      },
      turns: {
        supportsSteer: true,
        supportsInterrupt: true,
        supportsStreaming: true,
        supportsAttachments: true,
      },
      approvals: {
        supportsRuntimeRequests: true,
      },
    },
    lastError: null,
    createdAt: NOW,
    updatedAt: NOW,
  } as unknown as OrchestrationV2ProviderSession;
}

function makeProviderThread(input: {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly threadId: ThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly providerThreadId: ProviderThreadId;
  readonly nativeId?: string | undefined;
  readonly itemIdentityVersion?: 2 | undefined;
}): OrchestrationV2ProviderThread {
  return {
    id: input.providerThreadId,
    appThreadId: input.threadId,
    ownerNodeId: null,
    driver: input.driver,
    providerInstanceId: input.instanceId,
    providerSessionId: input.providerSessionId,
    status: "idle",
    nativeThreadRef:
      input.nativeId === undefined
        ? null
        : { driver: input.driver, nativeId: input.nativeId, strength: "strong" },
    nativeConversationHeadRef: null,
    ...(input.itemIdentityVersion === undefined
      ? {}
      : { nativeMetadata: { itemIdentityVersion: input.itemIdentityVersion } }),
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    createdAt: NOW,
    updatedAt: NOW,
  } as unknown as OrchestrationV2ProviderThread;
}

function makeTurnInput(input: {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly runId?: RunId;
  readonly attemptId?: RunAttemptId;
  readonly text?: string;
  readonly providerTurnOrdinal?: number;
}): ProviderAdapter.ProviderAdapterTurnInput {
  const runId = input.runId ?? RunId.make("run-1");
  const attemptId = input.attemptId ?? RunAttemptId.make("attempt-1");
  return {
    appThread: makeAppThread(input.threadId, input.instanceId),
    threadId: input.threadId,
    runId,
    runOrdinal: 1,
    providerTurnOrdinal: input.providerTurnOrdinal ?? 1,
    attemptId,
    rootNodeId: NodeId.make("node-1"),
    providerThread: input.providerThread,
    message: {
      messageId: MessageId.make("msg-1"),
      text: input.text ?? "Original user prompt",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection: { instanceId: input.instanceId, model: "test-model" },
    runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: "/tmp/workspace",
    }),
  };
}

function makeRunningProviderTurn(input: {
  readonly driver: ProviderDriverKind;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly attemptId: RunAttemptId;
  readonly status: OrchestrationV2ProviderTurn["status"];
}): OrchestrationV2ProviderTurn {
  return {
    id: input.providerTurnId,
    providerThreadId: input.providerThreadId,
    nodeId: NodeId.make("node-1"),
    runAttemptId: input.attemptId,
    nativeTurnRef: {
      driver: input.driver,
      nativeId: String(input.providerTurnId),
      strength: "strong",
    },
    ordinal: PositiveInt.make(1),
    status: input.status,
    startedAt: NOW,
    completedAt: input.status === "running" ? null : NOW,
  };
}

interface FakeInnerRuntimeHandle {
  readonly gen: number;
  readonly leaseId: string;
  readonly leaseEpoch: number;
  readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterEvent, Cause.Done>;
  readonly startedTurns: Array<ProviderAdapter.ProviderAdapterTurnInput>;
  readonly resumedTurns: Array<ProviderAdapter.ProviderAdapterResumeTurnInput>;
  readonly resumedThreads: Array<OrchestrationV2ProviderThread>;
  readonly ensuredThreads: Array<ProviderAdapter.ProviderAdapterEnsureThreadInput>;
  readonly steeredTurns: Array<ProviderAdapter.ProviderAdapterSteerInput>;
  readonly interruptedTurns: Array<ProviderAdapter.ProviderAdapterInterruptInput>;
  readonly receivedResumeNativeId: string | undefined;
  readonly receivedItemIdentityVersion: 2 | undefined;
  readonly receivedModelSelection?: ModelSelection | undefined;
  readonly receivedRuntimePolicy?: ProviderAdapter.ProviderAdapterRuntimePolicy | undefined;
  safe: boolean;
  pendingBg: boolean;
  onInterrupt?: (
    input: ProviderAdapter.ProviderAdapterInterruptInput,
    handle: FakeInnerRuntimeHandle,
  ) => Effect.Effect<void>;
  onStartTurn?: (
    input: ProviderAdapter.ProviderAdapterTurnInput,
    handle: FakeInnerRuntimeHandle,
  ) => Effect.Effect<void>;
  onResumeTurn?: (
    input: ProviderAdapter.ProviderAdapterResumeTurnInput,
    handle: FakeInnerRuntimeHandle,
  ) => Effect.Effect<void>;
}

interface FakeCoordinatorRig {
  readonly coordinator: LaunchHookCoordinator;
  readonly timeline: Array<string>;
  readonly preparedInputs: Array<{
    readonly resumeId: string | undefined;
    readonly leaseId: string;
    readonly leaseEpoch: number;
    readonly modelSelection: ModelSelection;
    readonly cwd: string;
  }>;
  readonly releases: Array<{
    readonly leaseId: string;
    readonly leaseEpoch: number;
    readonly reason: string;
    readonly nativeSessionId: string | undefined;
    readonly report: { readonly error_kind?: string; readonly reset_at?: number } | undefined;
  }>;
  readonly emitRestartRequired: (event: LaunchHookRestartRequiredEvent) => Effect.Effect<void>;
  readonly emitRestartDeadline: (event: LaunchHookRestartRequiredEvent) => Effect.Effect<boolean>;
  readonly setNextPrepareError: (error: LaunchHookNoAvailableAccountError | undefined) => void;
}

function makeFakeCoordinatorRig(): FakeCoordinatorRig {
  const timeline: Array<string> = [];
  const preparedInputs: FakeCoordinatorRig["preparedInputs"] = [];
  const releases: FakeCoordinatorRig["releases"] = [];
  let leaseCounter = 0;
  let nextPrepareError: LaunchHookNoAvailableAccountError | undefined = undefined;
  let activeLease:
    | {
        readonly leaseId: string;
        readonly leaseEpoch: number;
        releaseReason: string;
        nativeSessionId: string | undefined;
        report: { readonly error_kind?: string; readonly reset_at?: number } | undefined;
        readonly onRestartRequired?: (event: LaunchHookRestartRequiredEvent) => Effect.Effect<void>;
        readonly onRestartDeadline?: (
          event: LaunchHookRestartRequiredEvent,
        ) => Effect.Effect<boolean>;
      }
    | undefined = undefined;

  const coordinator: LaunchHookCoordinator = {
    enabled: true,
    prepareForSession: (input) =>
      Effect.gen(function* () {
        if (nextPrepareError !== undefined) {
          const err = nextPrepareError;
          nextPrepareError = undefined;
          timeline.push(`prepare:error:${err._tag}`);
          return yield* err;
        }
        leaseCounter += 1;
        const leaseId = `lease-${leaseCounter}`;
        const leaseEpoch = leaseCounter;
        const prepared: LaunchHookPreparedSession = {
          sessionId: String(input.providerSessionId),
          provider:
            input.driver === "claudeAgent" ? "claude" : input.driver === "codex" ? "codex" : "agy",
          leaseId,
          leaseEpoch,
          hostConfigDir: `/tmp/hook-home-${leaseCounter}`,
          mounts: [],
          env: {},
          extraArgs: [],
        };
        const leaseState = {
          leaseId,
          leaseEpoch,
          releaseReason: "manual_shutdown",
          nativeSessionId: input.initialNativeThreadId,
          report: undefined as
            | { readonly error_kind?: string; readonly reset_at?: number }
            | undefined,
          ...(input.onRestartRequired === undefined
            ? {}
            : { onRestartRequired: input.onRestartRequired }),
          ...(input.onRestartDeadline === undefined
            ? {}
            : { onRestartDeadline: input.onRestartDeadline }),
        };
        activeLease = leaseState;
        preparedInputs.push({
          resumeId: input.initialNativeThreadId,
          leaseId,
          leaseEpoch,
          modelSelection: input.modelSelection,
          cwd: input.cwd,
        });
        timeline.push(`prepare:${leaseId}:resume=${input.initialNativeThreadId ?? "none"}`);

        // Registered BEFORE adapter.openSession so LIFO closes inner adapter first, then releases lease.
        yield* Scope.addFinalizer(
          input.sessionScope,
          Effect.sync(() => {
            releases.push({
              leaseId,
              leaseEpoch,
              reason: leaseState.releaseReason,
              nativeSessionId: leaseState.nativeSessionId,
              report: leaseState.report,
            });
            timeline.push(`release:${leaseId}:${leaseState.releaseReason}`);
            if (activeLease === leaseState) {
              activeLease = undefined;
            }
          }),
        );
        return prepared;
      }),
    noteReleaseReason: (_id, reason) => {
      if (activeLease !== undefined) {
        activeLease.releaseReason = reason;
      }
    },
    reportFailure: (_id, failure) =>
      Effect.sync(() => {
        if (activeLease === undefined) return;
        if (failure.class !== "usage_limit" && failure.class !== "permission_error") return;
        const resetAtMs = failure.resetAt ? Date.parse(failure.resetAt) : Number.NaN;
        const resetAt = Number.isFinite(resetAtMs) && resetAtMs > 0 ? resetAtMs / 1_000 : undefined;
        const errorKind = failure.class === "usage_limit" ? "quota_exhausted" : "auth_failed";
        activeLease.report = {
          error_kind: errorKind,
          ...(resetAt === undefined ? {} : { reset_at: resetAt }),
        };
        timeline.push(`report:${activeLease.leaseId}:${errorKind}`);
      }),
    releaseIfPendingRestart: () => Effect.void,
    observeProviderThread: (_id, providerThread) =>
      Effect.sync(() => {
        if (providerThread.ownerNodeId !== null) return;
        const nativeId = providerThread.nativeThreadRef?.nativeId;
        if (activeLease !== undefined && nativeId) {
          activeLease.nativeSessionId = nativeId;
        }
      }),
    observeEvent: () => Effect.void,
    onSessionMaybeIdle: () => Effect.void,
    shutdown: Effect.void,
  };

  return {
    coordinator,
    timeline,
    preparedInputs,
    releases,
    emitRestartRequired: (event) =>
      activeLease?.onRestartRequired ? activeLease.onRestartRequired(event) : Effect.void,
    emitRestartDeadline: (event) =>
      activeLease?.onRestartDeadline ? activeLease.onRestartDeadline(event) : Effect.succeed(false),
    setNextPrepareError: (error) => {
      nextPrepareError = error;
    },
  };
}

function makeFakeInnerFactory(input: {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly providerSessionId: ProviderSessionId;
  readonly supportsResumeTurn: boolean;
  readonly members?: Partial<ProviderAdapter.ProviderAdapterSessionRuntime>;
  readonly timeline: Array<string>;
  readonly onCreated?: (handle: FakeInnerRuntimeHandle) => void;
}) {
  const handles: Array<FakeInnerRuntimeHandle> = [];
  const openInnerSession = (args: {
    readonly innerScope: Scope.Scope;
    readonly launchHookSession: LaunchHookPreparedSession | undefined;
    readonly resumeNativeThreadId: string | undefined;
    readonly resumeItemIdentityVersion: 2 | undefined;
    readonly modelSelection?: ModelSelection | undefined;
    readonly runtimePolicy?: ProviderAdapter.ProviderAdapterRuntimePolicy | undefined;
  }): Effect.Effect<ProviderAdapter.ProviderAdapterSessionRuntime> =>
    Effect.gen(function* () {
      const gen = handles.length + 1;
      const leaseId = args.launchHookSession?.leaseId ?? `unhooked-${gen}`;
      const leaseEpoch = args.launchHookSession?.leaseEpoch ?? gen;
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent, Cause.Done>();
      const handle: FakeInnerRuntimeHandle = {
        gen,
        leaseId,
        leaseEpoch,
        events,
        startedTurns: [],
        resumedTurns: [],
        resumedThreads: [],
        ensuredThreads: [],
        steeredTurns: [],
        interruptedTurns: [],
        receivedResumeNativeId: args.resumeNativeThreadId,
        receivedItemIdentityVersion: args.resumeItemIdentityVersion,
        receivedModelSelection: args.modelSelection,
        receivedRuntimePolicy: args.runtimePolicy,
        safe: true,
        pendingBg: false,
      };
      handles.push(handle);
      input.timeline.push(`openInner:${leaseId}`);

      yield* Scope.addFinalizer(
        args.innerScope,
        Effect.sync(() => {
          input.timeline.push(`closeInner:${leaseId}`);
        }).pipe(Effect.andThen(Queue.end(events).pipe(Effect.ignore))),
      );

      input.onCreated?.(handle);

      const sessionSnapshot = makeProviderSession(
        input.driver,
        input.instanceId,
        input.providerSessionId,
      );

      const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
        instanceId: input.instanceId,
        driver: input.driver,
        providerSessionId: input.providerSessionId,
        providerSession: sessionSnapshot,
        ...input.members,
        events: Stream.fromQueue(events),
        hasPendingBackgroundWork: Effect.sync(() => handle.pendingBg),
        isRolloverSafe: Effect.sync(() => handle.safe),
        ensureThread: (ensureInput) =>
          Effect.sync(() => {
            handle.ensuredThreads.push(ensureInput);
            input.timeline.push(`ensureThread:${leaseId}`);
            return makeProviderThread({
              driver: input.driver,
              instanceId: input.instanceId,
              threadId: ensureInput.threadId,
              providerSessionId: input.providerSessionId,
              providerThreadId:
                ensureInput.existingProviderThread?.id ?? ProviderThreadId.make(`pth-new-${gen}`),
              nativeId: `native-new-${gen}`,
              itemIdentityVersion: 2,
            });
          }),
        resumeThread: (resumeInput) =>
          Effect.sync(() => {
            handle.resumedThreads.push(resumeInput.providerThread);
            input.timeline.push(`resumeThread:${leaseId}`);
            return {
              ...resumeInput.providerThread,
              providerSessionId: input.providerSessionId,
              status: "idle",
            };
          }),
        startTurn: (turnInput) =>
          Effect.suspend(() => {
            handle.startedTurns.push(turnInput);
            input.timeline.push(`startTurn:${leaseId}:ord=${turnInput.providerTurnOrdinal}`);
            return handle.onStartTurn ? handle.onStartTurn(turnInput, handle) : Effect.void;
          }),
        ...(input.supportsResumeTurn
          ? {
              resumeTurn: (resumeTurnInput: ProviderAdapter.ProviderAdapterResumeTurnInput) =>
                Effect.suspend(() => {
                  handle.resumedTurns.push(resumeTurnInput);
                  input.timeline.push(
                    `resumeTurn:${leaseId}:ord=${resumeTurnInput.providerTurnOrdinal}`,
                  );
                  return handle.onResumeTurn
                    ? handle.onResumeTurn(resumeTurnInput, handle)
                    : Effect.void;
                }),
            }
          : {}),
        steerTurn: (steerInput) =>
          Effect.sync(() => {
            handle.steeredTurns.push(steerInput);
            input.timeline.push(`steer:${leaseId}:${String(steerInput.providerTurnId)}`);
          }),
        interruptTurn: (interruptInput) =>
          Effect.suspend(() => {
            handle.interruptedTurns.push(interruptInput);
            input.timeline.push(`interrupt:${leaseId}:${String(interruptInput.providerTurnId)}`);
            return handle.onInterrupt ? handle.onInterrupt(interruptInput, handle) : Effect.void;
          }),
        respondToRuntimeRequest: () => Effect.void,
        readThreadSnapshot: ({ providerThread }) =>
          Effect.succeed({ providerThread, messages: [], runtimeRequests: [] }),
        rollbackThread: ({ providerThread }) =>
          Effect.succeed({ providerThread, messages: [], runtimeRequests: [] }),
        forkThread: ({ sourceProviderThread }) => Effect.succeed(sourceProviderThread),
      };
      return runtime;
    });

  return { handles, openInnerSession };
}

function collectUntilMatch<A>(
  queue: Queue.Queue<A>,
  predicate: (events: ReadonlyArray<A>) => boolean,
): Effect.Effect<ReadonlyArray<A>> {
  return Effect.gen(function* () {
    const collected: Array<A> = [];
    while (!predicate(collected)) {
      collected.push(yield* Queue.take(queue));
    }
    return collected;
  });
}

type ProxyEventTarget =
  | FakeInnerRuntimeHandle
  | Queue.Queue<ProviderAdapter.ProviderAdapterEvent, Cause.Done>;

const targetQueue = (target: ProxyEventTarget) => ("events" in target ? target.events : target);

type TurnItemVariantFields =
  | {
      readonly type: "command_execution";
      readonly title: string;
      readonly input: string;
      readonly output: string;
      readonly exitCode?: number;
    }
  | {
      readonly type: "assistant_message";
      readonly title: string | null;
      readonly messageId: MessageId;
      readonly text: string;
      readonly streaming: boolean;
    }
  | {
      readonly type: "reasoning";
      readonly title: string;
      readonly text: string;
      readonly streaming: boolean;
    }
  | {
      readonly type: "error";
      readonly title: string | null;
      readonly failure: OrchestrationV2ProviderFailure;
    };

function makeProxyEvents(base: {
  readonly driver: ProviderDriverKind;
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly attemptId: RunAttemptId;
  readonly runId?: RunId;
}) {
  return {
    turn: (
      target: ProxyEventTarget,
      providerTurnId: ProviderTurnId,
      status: OrchestrationV2ProviderTurn["status"],
    ) => {
      Queue.offerUnsafe(targetQueue(target), {
        type: "provider_turn.updated",
        driver: base.driver,
        threadId: base.threadId,
        providerTurn: makeRunningProviderTurn({
          driver: base.driver,
          providerThreadId: base.providerThreadId,
          providerTurnId,
          attemptId: base.attemptId,
          status,
        }),
      });
    },
    terminal: (
      target: ProxyEventTarget,
      providerTurnId: ProviderTurnId,
      status: "completed" | "interrupted" | "failed",
      opts?: {
        readonly failure?: OrchestrationV2ProviderFailure;
        readonly failureItemOrdinal?: number;
        readonly runOrdinal?: number;
        readonly threadDisposition?: "reusable" | "broken";
        readonly promptDropped?: true;
      },
    ) => {
      const runOrdinal = PositiveInt.make(opts?.runOrdinal ?? 1);
      const threadDisposition = opts?.threadDisposition ?? "reusable";
      const promptDropped =
        opts?.promptDropped === undefined ? {} : { promptDropped: true as const };
      Queue.offerUnsafe(
        targetQueue(target),
        status === "failed"
          ? {
              type: "turn.terminal",
              driver: base.driver,
              providerThreadId: base.providerThreadId,
              providerTurnId,
              runOrdinal,
              failureItemOrdinal: PositiveInt.make(opts?.failureItemOrdinal ?? 101),
              status: "failed",
              failure:
                opts?.failure ?? makeProviderFailure({ class: "usage_limit", retryable: true }),
              threadDisposition,
              ...promptDropped,
            }
          : {
              type: "turn.terminal",
              driver: base.driver,
              providerThreadId: base.providerThreadId,
              providerTurnId,
              runOrdinal,
              status,
              failure: null,
              threadDisposition,
              ...promptDropped,
            },
      );
    },
    item: (
      target: ProxyEventTarget,
      providerTurnId: ProviderTurnId,
      input: {
        readonly id: TurnItemId;
        readonly runId?: RunId;
        readonly nodeId?: NodeId;
        readonly ordinal?: number;
        readonly status: OrchestrationV2TurnItem["status"];
      } & TurnItemVariantFields,
    ) => {
      const itemBase = {
        id: input.id,
        threadId: base.threadId,
        runId: input.runId ?? base.runId ?? RunId.make("run-1"),
        nodeId: input.nodeId ?? NodeId.make("node-1"),
        providerThreadId: base.providerThreadId,
        providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: PositiveInt.make(input.ordinal ?? 1),
        status: input.status,
        startedAt: NOW,
        completedAt: input.status === "running" ? null : NOW,
        updatedAt: NOW,
      };
      let turnItem: OrchestrationV2TurnItem;
      switch (input.type) {
        case "command_execution":
          turnItem = {
            ...itemBase,
            type: "command_execution",
            title: input.title,
            input: input.input,
            output: input.output,
            ...(input.exitCode === undefined ? {} : { exitCode: input.exitCode }),
          };
          break;
        case "assistant_message":
          turnItem = {
            ...itemBase,
            type: "assistant_message",
            title: input.title,
            messageId: input.messageId,
            text: input.text,
            streaming: input.streaming,
          };
          break;
        case "reasoning":
          turnItem = {
            ...itemBase,
            type: "reasoning",
            title: input.title,
            text: input.text,
            streaming: input.streaming,
          };
          break;
        case "error":
          turnItem = {
            ...itemBase,
            type: "error",
            title: input.title,
            failure: input.failure,
          };
          break;
      }
      Queue.offerUnsafe(targetQueue(target), {
        type: "turn_item.updated",
        driver: base.driver,
        turnItem,
      });
    },
  };
}

const openProxyRig = Effect.fnUntraced(function* (input: {
  readonly launchHook: LaunchHookCoordinator;
  readonly sessionScope: Scope.Scope;
  readonly providerSessionId: ProviderSessionId;
  readonly threadId: ThreadId;
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly model?: string;
  readonly cwd?: string;
  readonly openInnerSession: OpenSessionWithLaunchHookRolloverOptions<never>["openInnerSession"];
  readonly safepointPollMs?: number;
  readonly interruptTimeoutMs?: number;
}) {
  const proxy = yield* openSessionWithLaunchHookRollover({
    launchHook: input.launchHook,
    sessionScope: input.sessionScope,
    providerSessionId: input.providerSessionId,
    threadId: input.threadId,
    driver: input.driver,
    modelSelection: { instanceId: input.instanceId, model: input.model ?? "test-model" },
    cwd: input.cwd ?? "/tmp/workspace",
    openInnerSession: input.openInnerSession,
    ...(input.safepointPollMs === undefined ? {} : { safepointPollMs: input.safepointPollMs }),
    ...(input.interruptTimeoutMs === undefined
      ? {}
      : { interruptTimeoutMs: input.interruptTimeoutMs }),
  });
  const observed = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
  yield* Stream.runForEach(proxy.events, (event) => Queue.offer(observed, event)).pipe(
    Effect.forkIn(input.sessionScope),
  );
  return { proxy, observed };
});

function routeAll(
  events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
  identity: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly attemptId: RunAttemptId;
    readonly providerThreadId: ProviderThreadId;
  },
) {
  let routing = RunExecutionService.makeProviderEventRoutingState({
    identity,
    providerTurnId: null,
  });
  let terminalAccepted = false;
  for (const event of events) {
    const [accepted, nextRouting] = RunExecutionService.routeProviderEvent(
      event,
      identity,
      routing,
    );
    routing = nextRouting;
    if (event.type === "turn.terminal") {
      terminalAccepted = accepted;
    }
  }
  return { routing, terminalAccepted };
}

describe("LaunchHookSessionProxy", () => {
  it.effect(
    "Capability 1 (Claude/Codex): mid-turn physical usage_limit rotates immediately with strict stop->release->prepare ordering and silent resumeTurn",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make("claudeAgent");
          const instanceId = ProviderInstanceId.make("claude-inst");
          const providerSessionId = ProviderSessionId.make("psess-cap1-claude");
          const threadId = ThreadId.make("thread-cap1-claude");
          const providerThreadId = ProviderThreadId.make("pth-1");
          const attemptId = RunAttemptId.make("attempt-1");
          const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId });
          const turn1Id = ProviderTurnId.make("pturn-seg-1");
          const turn2Id = ProviderTurnId.make("pturn-seg-2");

          const rig = makeFakeCoordinatorRig();
          const factory = makeFakeInnerFactory({
            driver,
            instanceId,
            providerSessionId,
            supportsResumeTurn: true,
            timeline: rig.timeline,
            onCreated: (handle) => {
              if (handle.gen === 1) {
                handle.onStartTurn = () =>
                  Effect.sync(() => {
                    emit.turn(handle, turn1Id, "running");
                    emit.turn(handle, turn1Id, "failed");
                    emit.terminal(handle, turn1Id, "failed", {
                      failure: makeProviderFailure({
                        class: "usage_limit",
                        message: "429 rate limit exceeded",
                        retryable: true,
                        resetAt: "2026-12-06T16:00:00.000Z",
                      }),
                    });
                  });
              } else if (handle.gen === 2) {
                handle.onResumeTurn = () =>
                  Effect.sync(() => {
                    emit.turn(handle, turn2Id, "running");
                    emit.turn(handle, turn2Id, "completed");
                    emit.terminal(handle, turn2Id, "completed");
                  });
              }
            },
          });

          const sessionScope = yield* Effect.scope;
          const { proxy, observed } = yield* openProxyRig({
            launchHook: rig.coordinator,
            sessionScope,
            providerSessionId,
            threadId,
            driver,
            instanceId,
            openInnerSession: factory.openInnerSession,
          });

          const pThread = makeProviderThread({
            driver,
            instanceId,
            threadId,
            providerSessionId,
            providerThreadId,
            nativeId: "claude-native-1",
          });
          yield* proxy.startTurn(
            makeTurnInput({ driver, instanceId, threadId, providerThread: pThread, attemptId }),
          );

          const events = yield* collectUntilMatch(observed, (list) =>
            list.some((e) => e.type === "turn.terminal" && e.status === "completed"),
          );

          // Segment 1's failed provider_turn.updated and turn.terminal must be suppressed.
          assert.isFalse(
            events.some(
              (e) =>
                (e.type === "provider_turn.updated" && e.providerTurn.status === "failed") ||
                (e.type === "turn.terminal" && e.status === "failed"),
            ),
          );
          const terminal = events.find((e) => e.type === "turn.terminal");
          assert.isDefined(terminal);
          assert.strictEqual(terminal.status, "completed");
          assert.strictEqual(terminal.providerTurnId, turn2Id);

          // Verify strict LIFO stop-before-write order: closeInner(1) -> release(1) -> prepare(2) -> openInner(2).
          const closeIdx = rig.timeline.indexOf("closeInner:lease-1");
          const releaseIdx = rig.timeline.indexOf("release:lease-1:quota_exhausted");
          const prepare2Idx = rig.timeline.indexOf("prepare:lease-2:resume=claude-native-1");
          const open2Idx = rig.timeline.indexOf("openInner:lease-2");
          assert.isTrue(closeIdx >= 0 && closeIdx < releaseIdx);
          assert.isTrue(releaseIdx < prepare2Idx);
          assert.isTrue(prepare2Idx < open2Idx);

          // Verify release carried native_session_id and numeric reset_at report.
          assert.strictEqual(rig.releases.length, 1);
          assert.strictEqual(rig.releases[0]!.nativeSessionId, "claude-native-1");
          assert.strictEqual(rig.releases[0]!.report?.error_kind, "quota_exhausted");
          assert.strictEqual(
            rig.releases[0]!.report?.reset_at,
            Date.parse("2026-12-06T16:00:00.000Z") / 1_000,
          );

          // Verify Segment 2 used resumeTurn with bumped providerTurnOrdinal and nativeThreadHasTurns: true.
          assert.strictEqual(factory.handles.length, 2);
          assert.strictEqual(factory.handles[1]!.resumedTurns.length, 1);
          assert.strictEqual(factory.handles[1]!.resumedTurns[0]!.providerTurnOrdinal, 2);
          assert.strictEqual(factory.handles[1]!.resumedTurns[0]!.nativeThreadHasTurns, true);
        }),
      ),
  );

  it.effect(
    "Capability 1 (Antigravity): usage_limit rotates via startTurn continuation and preserves itemIdentityVersion",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make("antigravity");
          const instanceId = ProviderInstanceId.make("agy-inst");
          const providerSessionId = ProviderSessionId.make("psess-cap1-agy");
          const threadId = ThreadId.make("thread-cap1-agy");
          const providerThreadId = ProviderThreadId.make("pth-agy-1");
          const attemptId = RunAttemptId.make("attempt-agy-1");
          const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId });
          const turn1Id = ProviderTurnId.make("pturn-agy-1");
          const turn2Id = ProviderTurnId.make("pturn-agy-2");

          const rig = makeFakeCoordinatorRig();
          const factory = makeFakeInnerFactory({
            driver,
            instanceId,
            providerSessionId,
            supportsResumeTurn: false,
            timeline: rig.timeline,
            onCreated: (handle) => {
              if (handle.gen === 1) {
                handle.onStartTurn = () =>
                  Effect.sync(() => {
                    emit.turn(handle, turn1Id, "running");
                    emit.terminal(handle, turn1Id, "failed", {
                      failure: makeProviderFailure({
                        class: "usage_limit",
                        message: "quota exceeded",
                        retryable: true,
                      }),
                    });
                  });
              } else if (handle.gen === 2) {
                handle.onStartTurn = () =>
                  Effect.sync(() => {
                    emit.turn(handle, turn2Id, "running");
                    emit.terminal(handle, turn2Id, "completed");
                  });
              }
            },
          });

          const sessionScope = yield* Effect.scope;
          const { proxy, observed } = yield* openProxyRig({
            launchHook: rig.coordinator,
            sessionScope,
            providerSessionId,
            threadId,
            driver,
            instanceId,
            model: "gemini-test",
            openInnerSession: factory.openInnerSession,
          });

          const pThread = makeProviderThread({
            driver,
            instanceId,
            threadId,
            providerSessionId,
            providerThreadId,
            nativeId: "agy-native-1",
            itemIdentityVersion: 2,
          });
          yield* proxy.startTurn(
            makeTurnInput({ driver, instanceId, threadId, providerThread: pThread, attemptId }),
          );

          const events = yield* collectUntilMatch(observed, (list) =>
            list.some((e) => e.type === "turn.terminal" && e.status === "completed"),
          );
          assert.isTrue(events.some((e) => e.type === "turn.terminal" && e.status === "completed"));
          assert.strictEqual(factory.handles[1]!.receivedResumeNativeId, "agy-native-1");
          assert.strictEqual(factory.handles[1]!.receivedItemIdentityVersion, 2);
          assert.strictEqual(factory.handles[1]!.startedTurns.length, 1);
          assert.strictEqual(
            factory.handles[1]!.startedTurns[0]!.message.text,
            "Continue where you left off.",
          );
          assert.strictEqual(factory.handles[1]!.startedTurns[0]!.providerTurnOrdinal, 2);
        }),
      ),
  );

  it.effect(
    "Capability 1 (promptDropped fallback): replays original prompt via startTurn instead of resumeTurn",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make("codex");
          const instanceId = ProviderInstanceId.make("codex-inst");
          const providerSessionId = ProviderSessionId.make("psess-dropped");
          const threadId = ThreadId.make("thread-dropped");
          const providerThreadId = ProviderThreadId.make("pth-dropped");
          const attemptId = RunAttemptId.make("attempt-dropped");
          const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId });
          const turn1Id = ProviderTurnId.make("pturn-drop-1");
          const turn2Id = ProviderTurnId.make("pturn-drop-2");

          const rig = makeFakeCoordinatorRig();
          const factory = makeFakeInnerFactory({
            driver,
            instanceId,
            providerSessionId,
            supportsResumeTurn: true,
            timeline: rig.timeline,
            onCreated: (handle) => {
              if (handle.gen === 1) {
                handle.onStartTurn = () =>
                  Effect.sync(() => {
                    emit.turn(handle, turn1Id, "running");
                    emit.terminal(handle, turn1Id, "failed", {
                      failure: makeProviderFailure({ class: "usage_limit", retryable: true }),
                      promptDropped: true,
                    });
                  });
              } else if (handle.gen === 2) {
                handle.onStartTurn = () =>
                  Effect.sync(() => {
                    emit.turn(handle, turn2Id, "running");
                    emit.terminal(handle, turn2Id, "completed");
                  });
              }
            },
          });

          const sessionScope = yield* Effect.scope;
          const { proxy, observed } = yield* openProxyRig({
            launchHook: rig.coordinator,
            sessionScope,
            providerSessionId,
            threadId,
            driver,
            instanceId,
            model: "gpt-test",
            openInnerSession: factory.openInnerSession,
          });

          const pThread = makeProviderThread({
            driver,
            instanceId,
            threadId,
            providerSessionId,
            providerThreadId,
            nativeId: "codex-native-1",
          });
          yield* proxy.startTurn(
            makeTurnInput({
              driver,
              instanceId,
              threadId,
              providerThread: pThread,
              attemptId,
              text: "Exact original user prompt",
            }),
          );

          yield* collectUntilMatch(observed, (list) =>
            list.some((e) => e.type === "turn.terminal" && e.status === "completed"),
          );
          assert.strictEqual(rig.preparedInputs[1]?.resumeId, "codex-native-1");
          assert.strictEqual(factory.handles[1]!.receivedResumeNativeId, "codex-native-1");
          assert.strictEqual(factory.handles[1]!.resumedThreads.length, 1);
          assert.strictEqual(factory.handles[1]!.resumedTurns.length, 0);
          assert.strictEqual(factory.handles[1]!.startedTurns.length, 1);
          assert.strictEqual(
            factory.handles[1]!.startedTurns[0]!.message.text,
            "Exact original user prompt",
          );
          assert.strictEqual(factory.handles[1]!.startedTurns[0]!.providerTurnOrdinal, 2);
        }),
      ),
  );

  it.effect(
    "Capability 1 (boundedness): emits single no_available_account terminal when pool is exhausted and caps rollovers at MAX_LAUNCH_HOOK_ROLLOVERS_PER_TURN",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make("claudeAgent");
          const instanceId = ProviderInstanceId.make("claude-inst");
          const providerSessionId = ProviderSessionId.make("psess-bounded");
          const threadId = ThreadId.make("thread-bounded");
          const providerThreadId = ProviderThreadId.make("pth-bounded");
          const attemptId = RunAttemptId.make("attempt-bounded");
          const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId });
          const turn1Id = ProviderTurnId.make("pturn-bounded-1");

          const rig = makeFakeCoordinatorRig();
          const factory = makeFakeInnerFactory({
            driver,
            instanceId,
            providerSessionId,
            supportsResumeTurn: true,
            timeline: rig.timeline,
            onCreated: (handle) => {
              handle.onStartTurn = () =>
                Effect.sync(() => {
                  rig.setNextPrepareError(
                    new LaunchHookNoAvailableAccountError({
                      provider: "claude",
                      retryAfterSeconds: 45,
                      detail: "No healthy claude account available.",
                    }),
                  );
                  emit.turn(handle, turn1Id, "running");
                  emit.terminal(handle, turn1Id, "failed", {
                    failure: makeProviderFailure({ class: "usage_limit", retryable: true }),
                  });
                });
            },
          });

          const sessionScope = yield* Effect.scope;
          const { proxy, observed } = yield* openProxyRig({
            launchHook: rig.coordinator,
            sessionScope,
            providerSessionId,
            threadId,
            driver,
            instanceId,
            openInnerSession: factory.openInnerSession,
          });

          const pThread = makeProviderThread({
            driver,
            instanceId,
            threadId,
            providerSessionId,
            providerThreadId,
            nativeId: "claude-bounded-1",
          });
          yield* proxy.startTurn(
            makeTurnInput({ driver, instanceId, threadId, providerThread: pThread, attemptId }),
          );

          const events = yield* collectUntilMatch(observed, (list) =>
            list.some(
              (e) =>
                e.type === "provider_session.updated" && e.providerSession.status === "stopped",
            ),
          );
          const terminals = events.filter((e) => e.type === "turn.terminal");
          assert.strictEqual(terminals.length, 1);
          assert.strictEqual(terminals[0]!.status, "failed");
          if (terminals[0]!.status === "failed") {
            assert.strictEqual(terminals[0]!.failure.class, "usage_limit");
            assert.strictEqual(terminals[0]!.failure.code, "no_available_account");
            assert.isDefined(terminals[0]!.failure.resetAt);
          }
          assert.strictEqual(terminals[0]!.providerTurnId, turn1Id);

          // Also verify MAX_LAUNCH_HOOK_ROLLOVERS_PER_TURN cap on repeated physical 429s.
          const capRig = makeFakeCoordinatorRig();
          const capFactory = makeFakeInnerFactory({
            driver,
            instanceId,
            providerSessionId: ProviderSessionId.make("psess-cap-limit"),
            supportsResumeTurn: true,
            timeline: capRig.timeline,
            onCreated: (handle) => {
              const failTurn = () =>
                Effect.sync(() => {
                  const turnId = ProviderTurnId.make(`pturn-cap-${handle.gen}`);
                  emit.turn(handle, turnId, "running");
                  emit.terminal(handle, turnId, "failed", {
                    failure: makeProviderFailure({ class: "usage_limit", retryable: true }),
                    failureItemOrdinal: handle.gen * 100 + 1,
                  });
                });
              handle.onStartTurn = failTurn;
              handle.onResumeTurn = failTurn;
            },
          });
          const capProxy = yield* openSessionWithLaunchHookRollover({
            launchHook: capRig.coordinator,
            sessionScope,
            providerSessionId: ProviderSessionId.make("psess-cap-limit"),
            threadId,
            driver,
            modelSelection: { instanceId, model: "test-model" },
            cwd: "/tmp/workspace",
            openInnerSession: capFactory.openInnerSession,
          });
          const capObserved = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          yield* Stream.runForEach(capProxy.events, (event) =>
            Queue.offer(capObserved, event),
          ).pipe(Effect.forkIn(sessionScope));
          yield* capProxy.startTurn(
            makeTurnInput({ driver, instanceId, threadId, providerThread: pThread, attemptId }),
          );
          const capEvents = yield* collectUntilMatch(capObserved, (list) =>
            list.some((e) => e.type === "turn.terminal"),
          );
          assert.strictEqual(capFactory.handles.length, MAX_LAUNCH_HOOK_ROLLOVERS_PER_TURN + 1);
          assert.strictEqual(capEvents.filter((e) => e.type === "turn.terminal").length, 1);

          const expired = makeFakeCoordinatorRig();
          const openError = yield* Effect.flip(
            openSessionWithLaunchHookRollover({
              launchHook: expired.coordinator,
              sessionScope,
              providerSessionId,
              threadId,
              driver,
              modelSelection: { instanceId, model: "test-model" },
              cwd: "/tmp/workspace",
              openInnerSession: (args) =>
                factory.openInnerSession(args).pipe(
                  Effect.tap(() => {
                    const lease = args.launchHookSession;
                    assert.isDefined(lease);
                    return expired.emitRestartDeadline({
                      event: "restart_required",
                      leaseId: lease.leaseId,
                      leaseEpoch: lease.leaseEpoch,
                      reason: "open_deadline",
                      deadlineAtMs: 0,
                    });
                  }),
                ),
            }),
          );
          assert.strictEqual(openError._tag, "LaunchHookCommandError");
          assert.strictEqual(expired.releases.length, MAX_LAUNCH_HOOK_ROLLOVERS_PER_TURN + 1);
        }),
      ),
  );

  it.effect(
    "Capability 2: defers graceful rollover while foreground tool or pending steer is active, rolls over cleanly at tool boundary, and remaps stale providerTurnId",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make("codex");
          const instanceId = ProviderInstanceId.make("codex-inst");
          const providerSessionId = ProviderSessionId.make("psess-cap2");
          const threadId = ThreadId.make("thread-cap2");
          const providerThreadId = ProviderThreadId.make("pth-cap2");
          const attemptId = RunAttemptId.make("attempt-cap2");
          const turn1Id = ProviderTurnId.make("pturn-cap2-1");
          const turn2Id = ProviderTurnId.make("pturn-cap2-2");
          const runId = RunId.make("run-cap2");
          const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId, runId });

          const rig = makeFakeCoordinatorRig();
          const factory = makeFakeInnerFactory({
            driver,
            instanceId,
            providerSessionId,
            supportsResumeTurn: true,
            timeline: rig.timeline,
            onCreated: (handle) => {
              if (handle.gen === 1) {
                handle.safe = false;
                handle.onStartTurn = () =>
                  Effect.sync(() => {
                    emit.turn(handle, turn1Id, "running");
                    emit.item(handle, turn1Id, {
                      id: TurnItemId.make("item-cmd-1"),
                      type: "command_execution",
                      status: "running",
                      title: "pnpm test",
                      input: "pnpm test",
                      output: "",
                    });
                  });
                handle.onInterrupt = () =>
                  Effect.sync(() => {
                    emit.turn(handle, turn1Id, "interrupted");
                    emit.terminal(handle, turn1Id, "interrupted");
                  });
              } else if (handle.gen === 2) {
                handle.onStartTurn = () =>
                  Effect.sync(() => {
                    emit.turn(handle, turn2Id, "running");
                  });
              }
            },
          });

          const sessionScope = yield* Effect.scope;
          const { proxy, observed } = yield* openProxyRig({
            launchHook: rig.coordinator,
            sessionScope,
            providerSessionId,
            threadId,
            driver,
            instanceId,
            model: "gpt-test",
            openInnerSession: factory.openInnerSession,
            safepointPollMs: 25,
          });

          const pThread = makeProviderThread({
            driver,
            instanceId,
            threadId,
            providerSessionId,
            providerThreadId,
            nativeId: "codex-cap2-native",
          });
          yield* proxy.startTurn(
            makeTurnInput({
              driver,
              instanceId,
              threadId,
              providerThread: pThread,
              runId,
              attemptId,
            }),
          );

          // Wait for running turn + running command item.
          yield* collectUntilMatch(observed, (list) =>
            list.some((e) => e.type === "turn_item.updated" && e.turnItem.status === "running"),
          );

          // Signal restart_required while command is still running: must NOT roll over yet.
          yield* rig.emitRestartRequired({
            event: "restart_required",
            leaseId: "lease-1",
            leaseEpoch: 1,
            reason: "pool_rebalance",
            deadlineAtMs: (yield* Clock.currentTimeMillis) + 60_000,
          });
          yield* TestClock.adjust(Duration.millis(80));
          assert.strictEqual(factory.handles.length, 1);
          assert.strictEqual(factory.handles[0]!.interruptedTurns.length, 0);

          // Finish command item and mark adapter safe -> graceful rollover triggers immediately!
          factory.handles[0]!.safe = true;
          emit.item(factory.handles[0]!, turn1Id, {
            id: TurnItemId.make("item-cmd-1"),
            type: "command_execution",
            status: "completed",
            title: "pnpm test",
            input: "pnpm test",
            output: "ok",
            exitCode: 0,
          });

          const eventsAfterSwap = yield* collectUntilMatch(observed, (list) =>
            list.some(
              (e) =>
                e.type === "provider_turn.updated" &&
                e.providerTurn.id === turn2Id &&
                e.providerTurn.status === "running",
            ),
          );
          assert.isFalse(
            eventsAfterSwap.some((e) => e.type === "turn.terminal" && e.status === "interrupted"),
          );
          assert.strictEqual(factory.handles.length, 2);
          assert.strictEqual(rig.releases[0]!.reason, "credentials_changed");

          // Verify stale providerTurnId (turn1Id) is remapped to live turn2Id on steerTurn & interruptTurn!
          yield* proxy.steerTurn({
            threadId,
            runId,
            providerThread: pThread,
            providerTurnId: turn1Id,
            message: {
              messageId: MessageId.make("msg-steer"),
              text: "Also check edge cases",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          });
          assert.strictEqual(factory.handles[1]!.steeredTurns.length, 1);
          assert.strictEqual(factory.handles[1]!.steeredTurns[0]!.providerTurnId, turn2Id);

          yield* proxy.interruptTurn({
            providerThread: pThread,
            providerTurnId: turn1Id,
          });
          assert.strictEqual(factory.handles[1]!.interruptedTurns.length, 1);
          assert.strictEqual(factory.handles[1]!.interruptedTurns[0]!.providerTurnId, turn2Id);
        }),
      ),
  );

  it.effect(
    "Capability 2 (Antigravity subagents + deadline forced rollover): lists stopped subagents on rollover prompt and forces rollover when deadline hits",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make("antigravity");
          const instanceId = ProviderInstanceId.make("agy-inst");
          const providerSessionId = ProviderSessionId.make("psess-cap2-agy");
          const threadId = ThreadId.make("thread-cap2-agy");
          const providerThreadId = ProviderThreadId.make("pth-cap2-agy");
          const attemptId = RunAttemptId.make("attempt-cap2-agy");
          const runId = RunId.make("run-cap2-agy");
          const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId, runId });
          const turn1Id = ProviderTurnId.make("pturn-agy-d1");
          const turn2Id = ProviderTurnId.make("pturn-agy-d2");

          const rig = makeFakeCoordinatorRig();
          const factory = makeFakeInnerFactory({
            driver,
            instanceId,
            providerSessionId,
            supportsResumeTurn: false,
            timeline: rig.timeline,
            onCreated: (handle) => {
              if (handle.gen === 1) {
                // Keep safe = false to exercise the deadline forced rollover path!
                handle.safe = false;
                handle.onStartTurn = () =>
                  Effect.sync(() => {
                    emit.turn(handle, turn1Id, "running");
                    Queue.offerUnsafe(handle.events, {
                      type: "subagent.updated",
                      driver,
                      subagent: {
                        id: NodeId.make("sub-item-1"),
                        threadId,
                        runId,
                        parentNodeId: NodeId.make("node-1"),
                        origin: "provider_native",
                        createdBy: "agent",
                        driver,
                        providerInstanceId: instanceId,
                        providerThreadId: null,
                        childThreadId: null,
                        nativeTaskRef: { driver, nativeId: "native-sub-42", strength: "strong" },
                        title: "Research Worker",
                        prompt: "inspect logs",
                        model: null,
                        status: "running",
                        result: null,
                        startedAt: NOW,
                        completedAt: null,
                        updatedAt: NOW,
                      },
                    });
                  });
                handle.onInterrupt = () =>
                  Effect.sync(() => {
                    emit.terminal(handle, turn1Id, "interrupted");
                  });
              } else if (handle.gen === 2) {
                handle.onStartTurn = () =>
                  Effect.sync(() => {
                    emit.turn(handle, turn2Id, "running");
                    emit.terminal(handle, turn2Id, "completed");
                  });
              }
            },
          });

          const sessionScope = yield* Effect.scope;
          const { proxy, observed } = yield* openProxyRig({
            launchHook: rig.coordinator,
            sessionScope,
            providerSessionId,
            threadId,
            driver,
            instanceId,
            model: "gemini-test",
            openInnerSession: factory.openInnerSession,
          });

          const pThread = makeProviderThread({
            driver,
            instanceId,
            threadId,
            providerSessionId,
            providerThreadId,
            nativeId: "agy-deadline-native",
          });
          yield* proxy.startTurn(
            makeTurnInput({
              driver,
              instanceId,
              threadId,
              providerThread: pThread,
              runId,
              attemptId,
            }),
          );

          yield* collectUntilMatch(observed, (list) =>
            list.some((e) => e.type === "subagent.updated"),
          );

          const handled = yield* rig.emitRestartDeadline({
            event: "restart_required",
            leaseId: "lease-1",
            leaseEpoch: 1,
            reason: "account_cutoff",
            deadlineAtMs: yield* Clock.currentTimeMillis,
          });
          assert.strictEqual(handled, true);

          yield* collectUntilMatch(observed, (list) =>
            list.some((e) => e.type === "turn.terminal" && e.status === "completed"),
          );
          assert.strictEqual(factory.handles.length, 2);
          assert.strictEqual(
            factory.handles[1]!.startedTurns[0]!.message.text,
            "Continue where you left off. Active subagents were stopped during the process restart (Research Worker (native-sub-42)); check their state or relaunch them if still needed.",
          );
        }),
      ),
  );

  it.effect(
    "Capability 2 races: declines mid-swap steer, aborts cleanly on user Stop, and forwards natural completion without continuing",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make("claudeAgent");
          const instanceId = ProviderInstanceId.make("claude-inst");
          const providerSessionId = ProviderSessionId.make("psess-races");
          const threadId = ThreadId.make("thread-races");
          const providerThreadId = ProviderThreadId.make("pth-races");
          const attemptId = RunAttemptId.make("attempt-races");
          const runId = RunId.make("run-races");
          const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId, runId });
          const turn1Id = ProviderTurnId.make("pturn-race-1");

          // Race A: user Stop & steer decline during in-flight swap.
          const rig = makeFakeCoordinatorRig();
          const interruptStarted = yield* Deferred.make<void>();
          const factory = makeFakeInnerFactory({
            driver,
            instanceId,
            providerSessionId,
            supportsResumeTurn: true,
            timeline: rig.timeline,
            onCreated: (handle) => {
              if (handle.gen === 1) {
                handle.onStartTurn = () =>
                  Effect.sync(() => {
                    emit.turn(handle, turn1Id, "running");
                  });
                // Hang interrupt slightly so steer and user Stop arrive mid-swap!
                handle.onInterrupt = () =>
                  Deferred.succeed(interruptStarted, undefined).pipe(Effect.andThen(Effect.never));
              }
            },
          });

          const sessionScope = yield* Effect.scope;
          const { proxy, observed } = yield* openProxyRig({
            launchHook: rig.coordinator,
            sessionScope,
            providerSessionId,
            threadId,
            driver,
            instanceId,
            openInnerSession: factory.openInnerSession,
            safepointPollMs: 20,
            interruptTimeoutMs: 5_000,
          });

          const pThread = makeProviderThread({
            driver,
            instanceId,
            threadId,
            providerSessionId,
            providerThreadId,
            nativeId: "claude-race-1",
          });
          yield* proxy.startTurn(
            makeTurnInput({
              driver,
              instanceId,
              threadId,
              providerThread: pThread,
              runId,
              attemptId,
            }),
          );
          yield* collectUntilMatch(observed, (list) =>
            list.some((e) => e.type === "provider_turn.updated"),
          );

          yield* rig.emitRestartRequired({
            event: "restart_required",
            leaseId: "lease-1",
            leaseEpoch: 1,
            reason: "rebalance",
            deadlineAtMs: undefined,
          });
          yield* Deferred.await(interruptStarted);

          // Steer while swap is mid-flight -> ProviderAdapterSteerDeclinedError!
          const steerExit = yield* Effect.exit(
            proxy.steerTurn({
              threadId,
              runId,
              providerThread: pThread,
              providerTurnId: turn1Id,
              message: {
                messageId: MessageId.make("msg-steer-mid"),
                text: "Wait a second",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
            }),
          );
          assert.isTrue(Exit.isFailure(steerExit));
          if (Exit.isFailure(steerExit)) {
            assert.strictEqual(
              (Cause.squash(steerExit.cause) as { readonly _tag?: string })._tag,
              "ProviderAdapterSteerDeclinedError",
            );
          }

          // User Stop aborts the rollover cleanly and never starts Segment 2!
          const stopFiber = yield* Effect.forkIn(
            proxy.interruptTurn({ providerThread: pThread, providerTurnId: turn1Id }),
            sessionScope,
          );
          yield* TestClock.adjust(Duration.millis(500));
          yield* Fiber.join(stopFiber);
          const events = yield* collectUntilMatch(observed, (list) =>
            list.some((e) => e.type === "turn.terminal"),
          );
          assert.strictEqual(factory.handles.length, 1);
          const terminal = events.find((e) => e.type === "turn.terminal");
          assert.isDefined(terminal);
          assert.strictEqual(terminal.status, "interrupted");
          assert.strictEqual(terminal.providerTurnId, turn1Id);

          // Race B: Natural completion beats rollover interrupt -> forwards completed, no Segment 2.
          const natRig = makeFakeCoordinatorRig();
          const natFactory = makeFakeInnerFactory({
            driver,
            instanceId,
            providerSessionId: ProviderSessionId.make("psess-natural"),
            supportsResumeTurn: true,
            timeline: natRig.timeline,
            onCreated: (handle) => {
              handle.onStartTurn = () =>
                Effect.sync(() => {
                  emit.turn(handle, turn1Id, "running");
                });
              handle.onInterrupt = () =>
                Effect.sync(() => {
                  emit.terminal(handle, turn1Id, "completed");
                });
            },
          });
          const natProxy = yield* openSessionWithLaunchHookRollover({
            launchHook: natRig.coordinator,
            sessionScope,
            providerSessionId: ProviderSessionId.make("psess-natural"),
            threadId,
            driver,
            modelSelection: { instanceId, model: "test-model" },
            cwd: "/tmp/workspace",
            openInnerSession: natFactory.openInnerSession,
            safepointPollMs: 20,
          });
          const natObserved = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          yield* Stream.runForEach(natProxy.events, (event) =>
            Queue.offer(natObserved, event),
          ).pipe(Effect.forkIn(sessionScope));
          yield* natProxy.startTurn(
            makeTurnInput({
              driver,
              instanceId,
              threadId,
              providerThread: pThread,
              runId,
              attemptId,
            }),
          );
          yield* collectUntilMatch(natObserved, (list) =>
            list.some((e) => e.type === "provider_turn.updated"),
          );
          yield* natRig.emitRestartRequired({
            event: "restart_required",
            leaseId: "lease-1",
            leaseEpoch: 1,
            reason: "rebalance",
            deadlineAtMs: undefined,
          });
          const natEvents = yield* collectUntilMatch(natObserved, (list) =>
            list.some((e) => e.type === "turn.terminal"),
          );
          assert.strictEqual(natFactory.handles.length, 1);
          assert.strictEqual(
            natEvents.find((e) => e.type === "turn.terminal")?.status,
            "completed",
          );
        }),
      ),
  );

  it.effect(
    "Unsafe exclusions: /compact turns never trigger rollover or usage_limit auto-continuation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make("claudeAgent");
          const instanceId = ProviderInstanceId.make("claude-inst");
          const providerSessionId = ProviderSessionId.make("psess-compact");
          const threadId = ThreadId.make("thread-compact");
          const providerThreadId = ProviderThreadId.make("pth-compact");
          const attemptId = RunAttemptId.make("attempt-compact");
          const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId });
          const turn1Id = ProviderTurnId.make("pturn-compact-1");

          const rig = makeFakeCoordinatorRig();
          const factory = makeFakeInnerFactory({
            driver,
            instanceId,
            providerSessionId,
            supportsResumeTurn: true,
            timeline: rig.timeline,
            onCreated: (handle) => {
              handle.onStartTurn = () =>
                Effect.sync(() => {
                  emit.turn(handle, turn1Id, "running");
                  emit.terminal(handle, turn1Id, "failed", {
                    failure: makeProviderFailure({ class: "usage_limit", retryable: true }),
                  });
                });
            },
          });

          const sessionScope = yield* Effect.scope;
          const proxy = yield* openSessionWithLaunchHookRollover({
            launchHook: rig.coordinator,
            sessionScope,
            providerSessionId,
            threadId,
            driver,
            modelSelection: { instanceId, model: "test-model" },
            cwd: "/tmp/workspace",
            openInnerSession: factory.openInnerSession,
          });
          const observed = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          const fiber = yield* Stream.runForEach(proxy.events, (event) =>
            Queue.offer(observed, event),
          ).pipe(Effect.forkIn(sessionScope));

          const pThread = makeProviderThread({
            driver,
            instanceId,
            threadId,
            providerSessionId,
            providerThreadId,
            nativeId: "claude-compact-1",
          });
          yield* proxy.startTurn(
            makeTurnInput({
              driver,
              instanceId,
              threadId,
              providerThread: pThread,
              attemptId,
              text: "/compact",
            }),
          );

          const events = yield* collectUntilMatch(observed, (list) =>
            list.some((e) => e.type === "turn.terminal"),
          );
          yield* Fiber.interrupt(fiber);
          assert.strictEqual(factory.handles.length, 1);
          const terminal = events.find((e) => e.type === "turn.terminal");
          assert.isDefined(terminal);
          assert.strictEqual(terminal.status, "failed");
        }),
      ),
  );

  it.effect(
    "Capability 2 defers graceful rollover while a runtime_request is pending and rolls over once resolved",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make("claudeAgent");
          const instanceId = ProviderInstanceId.make("claude-inst");
          const providerSessionId = ProviderSessionId.make("psess-req-defer");
          const threadId = ThreadId.make("thread-req-defer");
          const providerThreadId = ProviderThreadId.make("pth-req-defer");
          const attemptId = RunAttemptId.make("attempt-req-defer");
          const runId = RunId.make("run-req-defer");
          const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId, runId });
          const turn1Id = ProviderTurnId.make("pturn-req-1");
          const turn2Id = ProviderTurnId.make("pturn-req-2");
          const reqId = RuntimeRequestId.make("req-1");

          const rig = makeFakeCoordinatorRig();
          const factory = makeFakeInnerFactory({
            driver,
            instanceId,
            providerSessionId,
            supportsResumeTurn: true,
            timeline: rig.timeline,
            onCreated: (handle) => {
              if (handle.gen === 1) {
                handle.onStartTurn = () =>
                  Effect.sync(() => {
                    emit.turn(handle, turn1Id, "running");
                    Queue.offerUnsafe(handle.events, {
                      type: "runtime_request.updated",
                      driver,
                      threadId,
                      runtimeRequest: {
                        id: reqId,
                        nodeId: NodeId.make("node-1"),
                        providerTurnId: turn1Id,
                        nativeRequestRef: null,
                        kind: "command",
                        status: "pending",
                        responseCapability: { type: "live", providerSessionId },
                        createdAt: NOW,
                        resolvedAt: null,
                      },
                    });
                  });
                handle.onInterrupt = () =>
                  Effect.sync(() => {
                    emit.terminal(handle, turn1Id, "interrupted");
                  });
              } else if (handle.gen === 2) {
                handle.onResumeTurn = () =>
                  Effect.sync(() => {
                    emit.turn(handle, turn2Id, "running");
                  });
              }
            },
          });

          const sessionScope = yield* Effect.scope;
          const { proxy, observed } = yield* openProxyRig({
            launchHook: rig.coordinator,
            sessionScope,
            providerSessionId,
            threadId,
            driver,
            instanceId,
            openInnerSession: factory.openInnerSession,
            safepointPollMs: 25,
          });

          const pThread = makeProviderThread({
            driver,
            instanceId,
            threadId,
            providerSessionId,
            providerThreadId,
            nativeId: "claude-req-1",
          });
          yield* proxy.startTurn(
            makeTurnInput({
              driver,
              instanceId,
              threadId,
              providerThread: pThread,
              runId,
              attemptId,
            }),
          );
          yield* collectUntilMatch(observed, (list) =>
            list.some((e) => e.type === "runtime_request.updated"),
          );

          yield* rig.emitRestartRequired({
            event: "restart_required",
            leaseId: "lease-1",
            leaseEpoch: 1,
            reason: "rebalance",
            deadlineAtMs: undefined,
          });
          yield* TestClock.adjust(Duration.millis(80));
          assert.strictEqual(factory.handles.length, 1);

          // Resolve runtime request -> safepoint unlocks and rollover runs.
          Queue.offerUnsafe(factory.handles[0]!.events, {
            type: "runtime_request.updated",
            driver,
            threadId,
            runtimeRequest: {
              id: reqId,
              nodeId: NodeId.make("node-1"),
              providerTurnId: turn1Id,
              nativeRequestRef: null,
              kind: "command",
              status: "resolved",
              responseCapability: { type: "live", providerSessionId },
              createdAt: NOW,
              resolvedAt: NOW,
            },
          });
          yield* collectUntilMatch(observed, (list) =>
            list.some((e) => e.type === "provider_turn.updated" && e.providerTurn.id === turn2Id),
          );
          assert.strictEqual(factory.handles.length, 2);
        }),
      ),
  );

  it.effect(
    "I06: promptDropped on Segment 2 after Segment 1 persisted prompt resumes without replaying original user message",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make("codex");
          const instanceId = ProviderInstanceId.make("codex-inst");
          const providerSessionId = ProviderSessionId.make("psess-i06-seg2");
          const threadId = ThreadId.make("thread-i06-seg2");
          const providerThreadId = ProviderThreadId.make("pth-i06-seg2");
          const attemptId = RunAttemptId.make("attempt-i06-seg2");
          const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId });
          const turn1Id = ProviderTurnId.make("pturn-i06-1");
          const turn2Id = ProviderTurnId.make("pturn-i06-2");
          const turn3Id = ProviderTurnId.make("pturn-i06-3");

          const rig = makeFakeCoordinatorRig();
          const factory = makeFakeInnerFactory({
            driver,
            instanceId,
            providerSessionId,
            supportsResumeTurn: true,
            timeline: rig.timeline,
            onCreated: (handle) => {
              if (handle.gen === 1) {
                handle.onStartTurn = () =>
                  Effect.sync(() => {
                    emit.turn(handle, turn1Id, "running");
                    emit.terminal(handle, turn1Id, "failed", {
                      failure: makeProviderFailure({ class: "usage_limit", retryable: true }),
                    });
                  });
              } else if (handle.gen === 2) {
                handle.onResumeTurn = () =>
                  Effect.sync(() => {
                    emit.turn(handle, turn2Id, "running");
                    emit.terminal(handle, turn2Id, "failed", {
                      failure: makeProviderFailure({ class: "usage_limit", retryable: true }),
                      failureItemOrdinal: 201,
                      promptDropped: true,
                    });
                  });
              } else if (handle.gen === 3) {
                handle.onResumeTurn = () =>
                  Effect.sync(() => {
                    emit.turn(handle, turn3Id, "running");
                    emit.terminal(handle, turn3Id, "completed");
                  });
              }
            },
          });

          const sessionScope = yield* Effect.scope;
          const { proxy, observed } = yield* openProxyRig({
            launchHook: rig.coordinator,
            sessionScope,
            providerSessionId,
            threadId,
            driver,
            instanceId,
            model: "gpt-test",
            openInnerSession: factory.openInnerSession,
          });

          const pThread = makeProviderThread({
            driver,
            instanceId,
            threadId,
            providerSessionId,
            providerThreadId,
            nativeId: "codex-native-seg2",
          });
          yield* proxy.startTurn(
            makeTurnInput({
              driver,
              instanceId,
              threadId,
              providerThread: pThread,
              attemptId,
              text: "Original prompt already persisted in seg 1",
            }),
          );

          yield* collectUntilMatch(observed, (list) =>
            list.some((e) => e.type === "turn.terminal" && e.status === "completed"),
          );
          assert.strictEqual(factory.handles.length, 3);
          assert.strictEqual(rig.preparedInputs[2]?.resumeId, "codex-native-seg2");
          assert.strictEqual(factory.handles[2]!.receivedResumeNativeId, "codex-native-seg2");
          assert.strictEqual(factory.handles[2]!.resumedThreads.length, 1);
          assert.strictEqual(factory.handles[2]!.startedTurns.length, 0);
          assert.strictEqual(factory.handles[2]!.resumedTurns.length, 1);
          assert.strictEqual(factory.handles[2]!.resumedTurns[0]!.providerTurnOrdinal, 3);
        }),
      ),
  );

  it.effect(
    "I02: emitSyntheticTerminal emits provider_turn.updated before turn.terminal when Segment 1 failed before running",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make("claudeAgent");
          const instanceId = ProviderInstanceId.make("claude-inst");
          const providerSessionId = ProviderSessionId.make("psess-i02");
          const threadId = ThreadId.make("thread-i02");
          const providerThreadId = ProviderThreadId.make("pth-i02");
          const runId = RunId.make("run-i02");
          const attemptId = RunAttemptId.make("attempt-i02");
          const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId, runId });
          const turn1Id = ProviderTurnId.make("pturn-i02-1");

          const rig = makeFakeCoordinatorRig();
          const factory = makeFakeInnerFactory({
            driver,
            instanceId,
            providerSessionId,
            supportsResumeTurn: true,
            timeline: rig.timeline,
            onCreated: (handle) => {
              handle.onStartTurn = () =>
                Effect.sync(() => {
                  rig.setNextPrepareError(
                    new LaunchHookNoAvailableAccountError({
                      provider: "claude",
                      retryAfterSeconds: 30,
                      detail: "Pool exhausted.",
                    }),
                  );
                  // Fail before ever emitting status: "running".
                  emit.turn(handle, turn1Id, "failed");
                  emit.terminal(handle, turn1Id, "failed", {
                    failure: makeProviderFailure({ class: "usage_limit", retryable: true }),
                  });
                });
            },
          });

          const sessionScope = yield* Effect.scope;
          const { proxy, observed } = yield* openProxyRig({
            launchHook: rig.coordinator,
            sessionScope,
            providerSessionId,
            threadId,
            driver,
            instanceId,
            openInnerSession: factory.openInnerSession,
          });

          const pThread = makeProviderThread({
            driver,
            instanceId,
            threadId,
            providerSessionId,
            providerThreadId,
            nativeId: "claude-native-i02",
          });
          yield* proxy.startTurn(
            makeTurnInput({
              driver,
              instanceId,
              threadId,
              providerThread: pThread,
              runId,
              attemptId,
            }),
          );

          const events = yield* collectUntilMatch(observed, (list) =>
            list.some(
              (e) =>
                e.type === "provider_session.updated" && e.providerSession.status === "stopped",
            ),
          );

          const ptIdx = events.findIndex(
            (e) =>
              e.type === "provider_turn.updated" &&
              e.providerTurn.id === turn1Id &&
              e.providerTurn.status === "failed",
          );
          const termIdx = events.findIndex(
            (e) =>
              e.type === "turn.terminal" &&
              e.providerTurnId === turn1Id &&
              e.status === "failed" &&
              e.failure.code === "no_available_account",
          );
          assert.isTrue(ptIdx >= 0 && termIdx > ptIdx);

          const { routing, terminalAccepted } = routeAll(events, {
            threadId,
            runId,
            attemptId,
            providerThreadId,
          });
          assert.isTrue(terminalAccepted);
          assert.strictEqual(routing.rootProviderTurnId, turn1Id);
          assert.isTrue(routing.rootTurnEnded);
        }),
      ),
  );

  it.effect(
    "I10: rollover retires Segment 1 provider_turn as interrupted before Segment 2 running so no turn stays stuck running",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make("claudeAgent");
          const instanceId = ProviderInstanceId.make("claude-inst");
          const providerSessionId = ProviderSessionId.make("psess-i10");
          const threadId = ThreadId.make("thread-i10");
          const providerThreadId = ProviderThreadId.make("pth-i10");
          const runId = RunId.make("run-i10");
          const attemptId = RunAttemptId.make("attempt-i10");
          const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId, runId });
          const turn1Id = ProviderTurnId.make("pturn-i10-1");
          const turn2Id = ProviderTurnId.make("pturn-i10-2");

          const rig = makeFakeCoordinatorRig();
          const factory = makeFakeInnerFactory({
            driver,
            instanceId,
            providerSessionId,
            supportsResumeTurn: true,
            timeline: rig.timeline,
            onCreated: (handle) => {
              if (handle.gen === 1) {
                handle.onStartTurn = () =>
                  Effect.sync(() => {
                    emit.turn(handle, turn1Id, "running");
                    emit.turn(handle, turn1Id, "failed");
                    emit.terminal(handle, turn1Id, "failed", {
                      failure: makeProviderFailure({ class: "usage_limit", retryable: true }),
                    });
                  });
              } else if (handle.gen === 2) {
                handle.onResumeTurn = () =>
                  Effect.sync(() => {
                    emit.turn(handle, turn2Id, "running");
                    emit.turn(handle, turn2Id, "completed");
                    emit.terminal(handle, turn2Id, "completed");
                  });
              }
            },
          });

          const sessionScope = yield* Effect.scope;
          const { proxy, observed } = yield* openProxyRig({
            launchHook: rig.coordinator,
            sessionScope,
            providerSessionId,
            threadId,
            driver,
            instanceId,
            openInnerSession: factory.openInnerSession,
          });

          const pThread = makeProviderThread({
            driver,
            instanceId,
            threadId,
            providerSessionId,
            providerThreadId,
            nativeId: "claude-native-i10",
          });
          yield* proxy.startTurn(
            makeTurnInput({
              driver,
              instanceId,
              threadId,
              providerThread: pThread,
              runId,
              attemptId,
            }),
          );

          const events = yield* collectUntilMatch(observed, (list) =>
            list.some((e) => e.type === "turn.terminal" && e.status === "completed"),
          );

          const turnUpdates = events.filter((e) => e.type === "provider_turn.updated");
          const retireIdx = turnUpdates.findIndex(
            (e) => e.providerTurn.id === turn1Id && e.providerTurn.status === "interrupted",
          );
          const seg2RunningIdx = turnUpdates.findIndex(
            (e) => e.providerTurn.id === turn2Id && e.providerTurn.status === "running",
          );
          assert.isTrue(retireIdx >= 0 && seg2RunningIdx > retireIdx);

          const finalByTurnId = new Map<ProviderTurnId, OrchestrationV2ProviderTurn["status"]>();
          for (const u of turnUpdates) {
            finalByTurnId.set(u.providerTurn.id, u.providerTurn.status);
          }
          assert.strictEqual(finalByTurnId.get(turn1Id), "interrupted");
          assert.strictEqual(finalByTurnId.get(turn2Id), "completed");

          const { routing, terminalAccepted } = routeAll(events, {
            threadId,
            runId,
            attemptId,
            providerThreadId,
          });
          assert.isTrue(terminalAccepted);
          assert.strictEqual(routing.rootProviderTurnId, turn2Id);
          assert.isTrue(routing.rootTurnEnded);
        }),
      ),
  );

  it.effect(
    "I08: proxy runtime methods only substitute latestProviderThread when providerThread.id matches",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make("codex");
          const instanceId = ProviderInstanceId.make("codex-inst");
          const providerSessionId = ProviderSessionId.make("psess-i08");
          const threadId = ThreadId.make("thread-i08");
          const rootThreadId = ProviderThreadId.make("pth-i08-root");
          const childThreadId = ProviderThreadId.make("pth-i08-child");
          const attemptId = RunAttemptId.make("attempt-i08");
          const rootTurnId = ProviderTurnId.make("pturn-i08-root");
          const childTurnId = ProviderTurnId.make("pturn-i08-child");

          const innerEvents = yield* Queue.unbounded<
            ProviderAdapter.ProviderAdapterEvent,
            Cause.Done
          >();
          const recorded: Array<{
            readonly method: string;
            readonly threadId: ProviderThreadId;
            readonly nativeId: string | null;
            readonly turnId?: ProviderTurnId;
          }> = [];
          const record = (
            method: string,
            thread: OrchestrationV2ProviderThread,
            turnId?: ProviderTurnId,
          ) => {
            recorded.push({
              method,
              threadId: thread.id,
              nativeId: thread.nativeThreadRef?.nativeId ?? null,
              ...(turnId === undefined ? {} : { turnId }),
            });
          };

          const innerRuntime: ProviderAdapter.ProviderAdapterSessionRuntime = {
            instanceId,
            driver,
            providerSessionId,
            providerSession: makeProviderSession(driver, instanceId, providerSessionId),
            events: Stream.fromQueue(innerEvents),
            hasPendingBackgroundWork: Effect.succeed(false),
            hasPendingBackgroundWorkForThread: (providerThread) =>
              Effect.sync(() => {
                record("hasPendingBackgroundWorkForThread", providerThread);
                return false;
              }),
            isRolloverSafe: Effect.succeed(true),
            nativeTurnKept: ({ providerThread }) =>
              Effect.sync(() => {
                record("nativeTurnKept", providerThread);
                return true;
              }),
            injectHistory: ({ providerThread }) =>
              Effect.sync(() => {
                record("injectHistory", providerThread);
                return true;
              }),
            ensureThread: ({ existingProviderThread }) =>
              Effect.succeed(
                existingProviderThread ??
                  makeProviderThread({
                    driver,
                    instanceId,
                    threadId,
                    providerSessionId,
                    providerThreadId: rootThreadId,
                    nativeId: "root-native-1",
                  }),
              ),
            resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
            startTurn: () =>
              Effect.sync(() =>
                makeProxyEvents({
                  driver,
                  threadId,
                  providerThreadId: rootThreadId,
                  attemptId,
                }).turn(innerEvents, rootTurnId, "running"),
              ),
            steerTurn: (input) =>
              Effect.sync(() => {
                record("steerTurn", input.providerThread, input.providerTurnId);
              }),
            interruptTurn: () => Effect.void,
            applyModelSelection: (input) =>
              Effect.sync(() => {
                record("applyModelSelection", input.providerThread);
              }),
            applyThreadTitle: (input) =>
              Effect.sync(() => {
                record("applyThreadTitle", input.providerThread);
              }),
            stopTask: (input) =>
              Effect.sync(() => {
                record("stopTask", input.providerThread);
              }),
            awaitBackgroundTasks: (input) =>
              Effect.sync(() => {
                record("awaitBackgroundTasks", input.providerThread);
                return { matched: [] };
              }),
            stopSubagent: (input) =>
              Effect.sync(() => {
                record("stopSubagent", input.providerThread);
              }),
            unloadThread: (input) =>
              Effect.sync(() => {
                record("unloadThread", input.providerThread);
              }),
            respondToRuntimeRequest: () => Effect.void,
            readThreadSnapshot: (input) =>
              Effect.sync(() => {
                record("readThreadSnapshot", input.providerThread);
                return {
                  providerThread: input.providerThread,
                  messages: [],
                  runtimeRequests: [],
                };
              }),
            uploadFeedback: (input) =>
              Effect.sync(() => {
                record("uploadFeedback", input.providerThread);
                return { feedbackId: "fb-1" } as never;
              }),
            mcpApps: {
              listTools: (input) =>
                Effect.sync(() => {
                  record("mcpApps.listTools", input.providerThread);
                  return [];
                }),
              callTool: (input) =>
                Effect.sync(() => {
                  record("mcpApps.callTool", input.providerThread);
                  return { content: [], isError: false } as never;
                }),
              readResource: (input) =>
                Effect.sync(() => {
                  record("mcpApps.readResource", input.providerThread);
                  return { contents: [] } as never;
                }),
            },
            mcpSignIn: {
              start: (input) =>
                Effect.sync(() => {
                  record("mcpSignIn.start", input.providerThread);
                  return { authorizationUrl: null } as never;
                }),
              complete: (input) =>
                Effect.sync(() => {
                  record("mcpSignIn.complete", input.providerThread);
                }),
            },
            rollbackThread: (input) =>
              Effect.sync(() => {
                record("rollbackThread", input.providerThread);
                return {
                  providerThread: input.providerThread,
                  messages: [],
                  runtimeRequests: [],
                };
              }),
            forkThread: (input) =>
              Effect.sync(() => {
                record("forkThread", input.sourceProviderThread);
                return input.sourceProviderThread;
              }),
          };

          const rig = makeFakeCoordinatorRig();
          const sessionScope = yield* Effect.scope;
          const { proxy, observed } = yield* openProxyRig({
            launchHook: rig.coordinator,
            sessionScope,
            providerSessionId,
            threadId,
            driver,
            instanceId,
            model: "gpt-test",
            openInnerSession: () => Effect.succeed(innerRuntime),
          });

          const staleRoot = makeProviderThread({
            driver,
            instanceId,
            threadId,
            providerSessionId,
            providerThreadId: rootThreadId,
            nativeId: "root-native-stale",
          });
          const refreshedRoot = makeProviderThread({
            driver,
            instanceId,
            threadId,
            providerSessionId,
            providerThreadId: rootThreadId,
            nativeId: "root-native-fresh",
          });
          const childThread = makeProviderThread({
            driver,
            instanceId,
            threadId: ThreadId.make("thread-i08-child"),
            providerSessionId,
            providerThreadId: childThreadId,
            nativeId: "child-native-1",
          });

          yield* proxy.startTurn(
            makeTurnInput({
              driver,
              instanceId,
              threadId,
              providerThread: staleRoot,
              attemptId,
            }),
          );
          yield* collectUntilMatch(observed, (list) =>
            list.some(
              (e) => e.type === "provider_turn.updated" && e.providerTurn.id === rootTurnId,
            ),
          );
          // Refresh latestProviderThread for rootThreadId.
          Queue.offerUnsafe(innerEvents, {
            type: "provider_thread.updated",
            driver,
            providerThread: refreshedRoot,
          });
          yield* collectUntilMatch(observed, (list) =>
            list.some(
              (e) =>
                e.type === "provider_thread.updated" &&
                e.providerThread.nativeThreadRef?.nativeId === "root-native-fresh",
            ),
          );

          const invokeAll = (target: OrchestrationV2ProviderThread, turnId: ProviderTurnId) =>
            Effect.gen(function* () {
              yield* proxy.hasPendingBackgroundWorkForThread!(target);
              yield* proxy.nativeTurnKept!({ providerThread: target, nativeTurnId: "turn" });
              yield* proxy.injectHistory!({ providerThread: target, messages: [], context: "" });
              yield* proxy.steerTurn({
                threadId: target.appThreadId ?? threadId,
                runId: RunId.make("run-i08"),
                providerThread: target,
                providerTurnId: turnId,
                message: {
                  messageId: MessageId.make("steer-1"),
                  text: "hello",
                  attachments: [],
                  createdBy: "user",
                  creationSource: "web",
                },
              });
              yield* proxy.applyModelSelection!({
                providerThread: target,
                modelSelection: { instanceId, model: "gpt-test" },
              });
              yield* proxy.applyThreadTitle!({ providerThread: target, title: "Title" });
              yield* proxy.stopTask!({
                providerThread: target,
                taskId: "task-1",
              } as never);
              yield* proxy.awaitBackgroundTasks!({
                providerThread: target,
                taskIds: ["task-1"],
              } as never);
              yield* proxy.stopSubagent!({
                providerThread: target,
                subagentId: "sub-1",
              } as never);
              yield* proxy.unloadThread!({ providerThread: target } as never);
              yield* proxy.readThreadSnapshot({ providerThread: target } as never);
              yield* proxy.uploadFeedback!({ providerThread: target } as never);
              yield* proxy.mcpApps!.listTools({ providerThread: target } as never);
              yield* proxy.mcpApps!.callTool({ providerThread: target } as never);
              yield* proxy.mcpApps!.readResource({ providerThread: target } as never);
              yield* proxy.mcpSignIn!.start({ providerThread: target } as never);
              yield* proxy.mcpSignIn!.complete({ providerThread: target } as never);
              yield* proxy.rollbackThread({ providerThread: target, targetRunOrdinal: 0 } as never);
              yield* proxy.forkThread({ sourceProviderThread: target } as never);
            });

          yield* invokeAll(childThread, childTurnId);
          const childCalls = recorded.splice(0, recorded.length);
          assert.strictEqual(childCalls.length, 19);
          for (const call of childCalls) {
            assert.strictEqual(call.threadId, childThreadId, `${call.method} misrouted child`);
            assert.strictEqual(call.nativeId, "child-native-1", `${call.method} wrong nativeId`);
            if (call.method === "steerTurn") {
              assert.strictEqual(call.turnId, childTurnId);
            }
          }

          yield* invokeAll(staleRoot, rootTurnId);
          const rootCalls = recorded.splice(0, recorded.length);
          assert.strictEqual(rootCalls.length, 19);
          for (const call of rootCalls) {
            assert.strictEqual(call.threadId, rootThreadId, `${call.method} wrong root id`);
            assert.strictEqual(
              call.nativeId,
              "root-native-fresh",
              `${call.method} did not substitute refreshed root thread`,
            );
          }
        }),
      ),
  );

  it.effect(
    "I09: concurrent restart_graceful, restart_deadline, and usage_limit triggers deduplicate to one rotation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make("claudeAgent");
          const instanceId = ProviderInstanceId.make("claude-inst");
          const providerSessionId = ProviderSessionId.make("psess-i09");
          const threadId = ThreadId.make("thread-i09");
          const providerThreadId = ProviderThreadId.make("pth-i09");
          const attemptId = RunAttemptId.make("attempt-i09");
          const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId });
          const turn1Id = ProviderTurnId.make("pturn-i09-1");
          const turn2Id = ProviderTurnId.make("pturn-i09-2");
          const gen2Resumed = yield* Deferred.make<void>();
          const finishGen2 = yield* Deferred.make<void>();

          const rig = makeFakeCoordinatorRig();
          const factory = makeFakeInnerFactory({
            driver,
            instanceId,
            providerSessionId,
            supportsResumeTurn: true,
            timeline: rig.timeline,
            onCreated: (handle) => {
              if (handle.gen === 1) {
                handle.onStartTurn = () =>
                  Effect.sync(() => {
                    emit.turn(handle, turn1Id, "running");
                  });
                handle.onInterrupt = () =>
                  Effect.sync(() => {
                    emit.terminal(handle, turn1Id, "interrupted");
                  });
              } else if (handle.gen === 2) {
                handle.onResumeTurn = () =>
                  Effect.gen(function* () {
                    emit.turn(handle, turn2Id, "running");
                    yield* Deferred.succeed(gen2Resumed, undefined);
                    yield* Deferred.await(finishGen2);
                    emit.terminal(handle, turn2Id, "completed");
                  });
              }
            },
          });

          const sessionScope = yield* Effect.scope;
          const { proxy, observed } = yield* openProxyRig({
            launchHook: rig.coordinator,
            sessionScope,
            providerSessionId,
            threadId,
            driver,
            instanceId,
            openInnerSession: factory.openInnerSession,
            safepointPollMs: 10,
            interruptTimeoutMs: 500,
          });

          const pThread = makeProviderThread({
            driver,
            instanceId,
            threadId,
            providerSessionId,
            providerThreadId,
            nativeId: "claude-native-i09",
          });
          yield* proxy.startTurn(
            makeTurnInput({ driver, instanceId, threadId, providerThread: pThread, attemptId }),
          );
          yield* collectUntilMatch(observed, (list) =>
            list.some((e) => e.type === "provider_turn.updated" && e.providerTurn.id === turn1Id),
          );

          // Fire restart_required, restart_deadline, and a usage_limit terminal concurrently.
          const restartEvent: LaunchHookRestartRequiredEvent = {
            event: "restart_required",
            leaseId: "lease-1",
            leaseEpoch: 1,
            reason: "account_switch",
            deadlineAtMs: yield* Clock.currentTimeMillis,
          };
          yield* rig.emitRestartRequired(restartEvent);
          const deadlineHandled = yield* rig.emitRestartDeadline(restartEvent);
          assert.isTrue(deadlineHandled);
          emit.terminal(factory.handles[0]!, turn1Id, "failed", {
            failure: makeProviderFailure({ class: "usage_limit", retryable: true }),
          });

          yield* Deferred.await(gen2Resumed);
          // Advance TestClock past safepointPollMs so any queued duplicate rotation would fire.
          yield* TestClock.adjust(Duration.millis(50));
          yield* Deferred.succeed(finishGen2, undefined);

          const events = yield* collectUntilMatch(observed, (list) =>
            list.some((e) => e.type === "turn.terminal"),
          );
          const terminals = events.filter((e) => e.type === "turn.terminal");
          assert.strictEqual(terminals.length, 1);
          assert.strictEqual(terminals[0]!.status, "completed");
          assert.strictEqual(terminals[0]!.providerTurnId, turn2Id);
          assert.strictEqual(factory.handles.length, 2);
          assert.strictEqual(factory.handles[1]!.interruptedTurns.length, 0);
        }),
      ),
  );

  it.effect(
    "I13: restart_required delivered while openInnerSession is in flight is preserved on initial open and rollover",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make("claudeAgent");
          const instanceId = ProviderInstanceId.make("claude-inst");
          const providerSessionId = ProviderSessionId.make("psess-i13");
          const threadId = ThreadId.make("thread-i13");
          const providerThreadId = ProviderThreadId.make("pth-i13");
          const attemptId = RunAttemptId.make("attempt-i13");
          const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId });
          const turn1Id = ProviderTurnId.make("pturn-i13-1");
          const turn2Id = ProviderTurnId.make("pturn-i13-2");
          const turn3Id = ProviderTurnId.make("pturn-i13-3");

          const gen1OpenEntered = yield* Deferred.make<void>();
          const gen1OpenRelease = yield* Deferred.make<void>();
          const gen2OpenEntered = yield* Deferred.make<void>();
          const gen2OpenRelease = yield* Deferred.make<void>();

          const rig = makeFakeCoordinatorRig();
          const factory = makeFakeInnerFactory({
            driver,
            instanceId,
            providerSessionId,
            supportsResumeTurn: true,
            timeline: rig.timeline,
            onCreated: (handle) => {
              if (handle.gen === 1) {
                handle.onStartTurn = () =>
                  Effect.sync(() => {
                    emit.turn(handle, turn1Id, "running");
                  });
                handle.onInterrupt = () =>
                  Effect.sync(() => {
                    emit.terminal(handle, turn1Id, "interrupted");
                  });
              } else if (handle.gen === 2) {
                handle.onResumeTurn = () =>
                  Effect.sync(() => {
                    emit.turn(handle, turn2Id, "running");
                  });
                handle.onInterrupt = () =>
                  Effect.sync(() => {
                    emit.terminal(handle, turn2Id, "interrupted");
                  });
              } else if (handle.gen === 3) {
                handle.onResumeTurn = () =>
                  Effect.sync(() => {
                    emit.turn(handle, turn3Id, "running");
                    emit.terminal(handle, turn3Id, "completed");
                  });
              }
            },
          });

          const sessionScope = yield* Effect.scope;
          let openCount = 0;
          const openProxyFiber = yield* Effect.forkIn(
            openSessionWithLaunchHookRollover({
              launchHook: rig.coordinator,
              sessionScope,
              providerSessionId,
              threadId,
              driver,
              modelSelection: { instanceId, model: "test-model" },
              cwd: "/tmp/workspace",
              safepointPollMs: 10,
              openInnerSession: (args) =>
                Effect.gen(function* () {
                  openCount += 1;
                  const currentOpen = openCount;
                  if (currentOpen === 1) {
                    yield* Deferred.succeed(gen1OpenEntered, undefined);
                    yield* Deferred.await(gen1OpenRelease);
                  } else if (currentOpen === 2) {
                    yield* Deferred.succeed(gen2OpenEntered, undefined);
                    yield* Deferred.await(gen2OpenRelease);
                  }
                  return yield* factory.openInnerSession(args);
                }),
            }),
            sessionScope,
          );

          // Deliver restart_required for lease-1 while initial openInnerSession is still in flight.
          yield* Deferred.await(gen1OpenEntered);
          yield* rig.emitRestartRequired({
            event: "restart_required",
            leaseId: "lease-1",
            leaseEpoch: 1,
            reason: "early_startup_switch",
            deadlineAtMs: undefined,
          });
          yield* Deferred.succeed(gen1OpenRelease, undefined);
          const proxy = yield* Fiber.join(openProxyFiber);

          const observed = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          yield* Stream.runForEach(proxy.events, (event) => Queue.offer(observed, event)).pipe(
            Effect.forkIn(sessionScope),
          );

          const pThread = makeProviderThread({
            driver,
            instanceId,
            threadId,
            providerSessionId,
            providerThreadId,
            nativeId: "claude-native-i13",
          });
          yield* proxy.startTurn(
            makeTurnInput({ driver, instanceId, threadId, providerThread: pThread, attemptId }),
          );

          // Buffered startup restart triggers rollover into gen 2; deliver another restart_required
          // while gen 2's openInnerSession is in flight to test rollover buffering too.
          yield* Deferred.await(gen2OpenEntered);
          yield* rig.emitRestartRequired({
            event: "restart_required",
            leaseId: "lease-2",
            leaseEpoch: 2,
            reason: "mid_rollover_switch",
            deadlineAtMs: undefined,
          });
          yield* Deferred.succeed(gen2OpenRelease, undefined);

          const events = yield* collectUntilMatch(observed, (list) =>
            list.some((e) => e.type === "turn.terminal" && e.status === "completed"),
          );
          const terminal = events.find((e) => e.type === "turn.terminal");
          assert.isDefined(terminal);
          assert.strictEqual(terminal.status, "completed");
          assert.strictEqual(terminal.providerTurnId, turn3Id);
          assert.strictEqual(factory.handles.length, 3);
        }),
      ),
  );
});

describe("LaunchHookCoordinator bug fixes (PR #827)", () => {
  it.live(
    "Bug 1 & Bug 2: observeEvent reports turn.terminal usage_limit/permission_error, ignores no_available_account, and releaseIfPendingRestart releases stale idle leases",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* baseFs.makeTempDirectoryScoped({ prefix: "t3-lh-bugs-" });
          const releasePayloads: Array<Record<string, unknown>> = [];
          const credentialsReleases: Array<{
            readonly providerSessionId: ProviderSessionId;
            readonly detail: string;
            readonly onlyIfIdle: boolean;
          }> = [];
          let busy = false;
          let leaseCounter = 0;

          const layerScope = yield* Scope.make();
          const coordinator = yield* makeLaunchHookCoordinator({
            env: { [LAUNCH_HOOK_ENV]: "/fake/hook-unused-watch" },
            stateDir: tempDir,
            layerScope,
            fileSystem: baseFs,
            projectionStore: {
              getThreadRecords: () => Effect.succeed({ thread: undefined, contextTransfers: [] }),
            } as unknown as ProjectionStore.ProjectionStoreV2["Service"],
            isSessionBusy: () => Effect.succeed(busy),
            interruptActiveTurn: () => Effect.void,
            releaseSessionForCredentialsChanged: (input) =>
              Effect.sync(() => {
                credentialsReleases.push(input);
              }),
            runner: ({ args, stdin }) =>
              Effect.sync(() => {
                const sub = args.at(-1);
                if (sub === "prepare") {
                  leaseCounter += 1;
                  return {
                    code: 0,
                    stdout: JSON.stringify({
                      v: 1,
                      lease_id: `lease-bug-${leaseCounter}`,
                      lease_epoch: leaseCounter,
                      host_config_dir: path.join(tempDir, `cfg-${leaseCounter}`),
                      mounts: [],
                      env: {},
                      extra_args: [],
                    }),
                    stderr: "",
                  };
                }
                releasePayloads.push(JSON.parse(stdin) as Record<string, unknown>);
                return { code: 0, stdout: '{"ok":true}\n', stderr: "" };
              }),
          });

          const sessionScope1 = yield* Scope.make();
          const s1 = ProviderSessionId.make("psess-bug-1");
          yield* coordinator.prepareForSession({
            providerSessionId: s1,
            threadId: ThreadId.make("thread-bug-1"),
            driver: ProviderDriverKind.make("claudeAgent"),
            modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "test" },
            cwd: tempDir,
            sessionScope: sessionScope1,
          });

          // Ignoring no_available_account: must NOT trigger stale-reuse release or attach a report.
          yield* coordinator.observeEvent(s1, {
            type: "turn.terminal",
            driver: ProviderDriverKind.make("claudeAgent"),
            providerThreadId: ProviderThreadId.make("pth-bug-1"),
            providerTurnId: ProviderTurnId.make("pturn-bug-1"),
            runOrdinal: PositiveInt.make(1),
            failureItemOrdinal: PositiveInt.make(1),
            status: "failed",
            failure: makeProviderFailure({
              class: "usage_limit",
              code: "no_available_account",
              retryable: true,
              resetAt: "2026-12-06T12:01:00.000Z",
            }),
            threadDisposition: "reusable",
          });
          yield* coordinator.releaseIfPendingRestart(s1);
          assert.strictEqual(credentialsReleases.length, 0);

          // Real physical usage_limit on turn.terminal -> recorded & triggers releaseIfPendingRestart when idle!
          const resetIso = "2026-12-06T15:30:00.000Z";
          yield* coordinator.observeEvent(s1, {
            type: "turn.terminal",
            driver: ProviderDriverKind.make("claudeAgent"),
            providerThreadId: ProviderThreadId.make("pth-bug-1"),
            providerTurnId: ProviderTurnId.make("pturn-bug-2"),
            runOrdinal: PositiveInt.make(1),
            failureItemOrdinal: PositiveInt.make(2),
            status: "failed",
            failure: makeProviderFailure({
              class: "usage_limit",
              message: "429 quota exceeded",
              retryable: true,
              resetAt: resetIso,
            }),
            threadDisposition: "reusable",
          });

          // When busy, releaseIfPendingRestart does nothing.
          busy = true;
          yield* coordinator.releaseIfPendingRestart(s1);
          assert.strictEqual(credentialsReleases.length, 0);

          // When idle, releaseIfPendingRestart synchronously releases the stale session before reuse!
          busy = false;
          yield* coordinator.releaseIfPendingRestart(s1);
          assert.strictEqual(credentialsReleases.length, 1);
          assert.strictEqual(credentialsReleases[0]!.onlyIfIdle, true);

          yield* Scope.close(sessionScope1, Exit.void);
          assert.strictEqual(releasePayloads.length, 1);
          assert.strictEqual(releasePayloads[0]?.reason, "quota_exhausted");
          assert.deepStrictEqual(releasePayloads[0]?.report, {
            error_kind: "quota_exhausted",
            rate_limit: { reset_at: Date.parse(resetIso) / 1_000 },
          });

          // Permission error on turn.terminal reports auth_failed on release.
          const sessionScope2 = yield* Scope.make();
          const s2 = ProviderSessionId.make("psess-bug-2");
          yield* coordinator.prepareForSession({
            providerSessionId: s2,
            threadId: ThreadId.make("thread-bug-2"),
            driver: ProviderDriverKind.make("codex"),
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
            cwd: tempDir,
            sessionScope: sessionScope2,
          });
          yield* coordinator.observeEvent(s2, {
            type: "turn.terminal",
            driver: ProviderDriverKind.make("codex"),
            providerThreadId: ProviderThreadId.make("pth-bug-2"),
            providerTurnId: ProviderTurnId.make("pturn-bug-3"),
            runOrdinal: PositiveInt.make(1),
            failureItemOrdinal: PositiveInt.make(1),
            status: "failed",
            failure: makeProviderFailure({
              class: "permission_error",
              message: "401 unauthorized",
              retryable: false,
            }),
            threadDisposition: "reusable",
          });
          yield* Scope.close(sessionScope2, Exit.void);
          yield* Scope.close(layerScope, Exit.void);

          assert.strictEqual(releasePayloads.length, 2);
          assert.deepStrictEqual(releasePayloads[1]?.report, {
            error_kind: "auth_failed",
          });
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "I12: closing sessionScope while prepareForSession is in flight releases without leaking a tracked watch lease",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* baseFs.makeTempDirectoryScoped({ prefix: "t3-lh-i12-" });
          const watchLogPath = path.join(tempDir, "watch.jsonl");
          const hookPath = path.join(tempDir, "mock-watch.mjs");
          yield* baseFs.writeFileString(
            hookPath,
            `#!/usr/bin/env node
import * as fs from "node:fs";
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (line.trim().length > 0) {
    fs.appendFileSync(${JSON.stringify(watchLogPath)}, line + "\\n");
    const msg = JSON.parse(line);
    if (msg.cmd === "track" && msg.lease_id === "lease-i12-2") {
      process.stdout.write(JSON.stringify({ event: "restart_required", lease_id: msg.lease_id, lease_epoch: msg.lease_epoch, reason: "probe" }) + "\\n");
    }
  }
});
rl.on("close", () => process.exit(0));
`,
          );
          yield* baseFs.chmod(hookPath, 0o755);

          const prepare1Entered = yield* Deferred.make<void>();
          const prepare1Release = yield* Deferred.make<void>();
          const releasePayloads: Array<Record<string, unknown>> = [];
          let leaseCounter = 0;

          const layerScope = yield* Scope.make();
          const coordinator = yield* makeLaunchHookCoordinator({
            env: { ...process.env, [LAUNCH_HOOK_ENV]: `${process.execPath} ${hookPath}` },
            stateDir: tempDir,
            layerScope,
            fileSystem: baseFs,
            projectionStore: {
              getThreadRecords: () => Effect.succeed({ thread: undefined, contextTransfers: [] }),
            } as unknown as ProjectionStore.ProjectionStoreV2["Service"],
            isSessionBusy: () => Effect.succeed(false),
            interruptActiveTurn: () => Effect.void,
            releaseSessionForCredentialsChanged: () => Effect.void,
            runner: ({ args, stdin }) =>
              Effect.gen(function* () {
                const sub = args.at(-1);
                if (sub === "prepare") {
                  leaseCounter += 1;
                  const n = leaseCounter;
                  if (n === 1) {
                    yield* Deferred.succeed(prepare1Entered, undefined);
                    yield* Deferred.await(prepare1Release);
                  }
                  return {
                    code: 0,
                    stdout: JSON.stringify({
                      v: 1,
                      lease_id: `lease-i12-${n}`,
                      lease_epoch: n,
                      host_config_dir: path.join(tempDir, `cfg-${n}`),
                      mounts: [],
                      env: {},
                      extra_args: [],
                    }),
                    stderr: "",
                  };
                }
                releasePayloads.push(JSON.parse(stdin) as Record<string, unknown>);
                return { code: 0, stdout: '{"ok":true}\n', stderr: "" };
              }),
          });

          const sessionScope1 = yield* Scope.make();
          const prepare1Fiber = yield* Effect.forkIn(
            coordinator.prepareForSession({
              providerSessionId: ProviderSessionId.make("psess-i12-1"),
              threadId: ThreadId.make("thread-i12-1"),
              driver: ProviderDriverKind.make("claudeAgent"),
              modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "test" },
              cwd: tempDir,
              sessionScope: sessionScope1,
            }),
            layerScope,
          );

          // Close sessionScope1 while prepare #1 is still in flight (without interrupting prepare1Fiber).
          yield* Deferred.await(prepare1Entered);
          yield* Scope.close(sessionScope1, Exit.void);
          yield* Deferred.succeed(prepare1Release, undefined);
          yield* Fiber.join(prepare1Fiber);
          assert.strictEqual(releasePayloads.length, 1);
          assert.strictEqual(releasePayloads[0]?.lease_id, "lease-i12-1");

          // Prepare lease #2 so watch starts and replays every entry currently in trackedLeases.
          const watchObservedLease2 = yield* Deferred.make<void>();
          const sessionScope2 = yield* Scope.make();
          yield* coordinator.prepareForSession({
            providerSessionId: ProviderSessionId.make("psess-i12-2"),
            threadId: ThreadId.make("thread-i12-2"),
            driver: ProviderDriverKind.make("claudeAgent"),
            modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "test" },
            cwd: tempDir,
            sessionScope: sessionScope2,
            onRestartRequired: () =>
              Deferred.succeed(watchObservedLease2, undefined).pipe(Effect.asVoid),
          });

          yield* Deferred.await(watchObservedLease2).pipe(Effect.timeout(Duration.seconds(3)));
          const raw = yield* baseFs.readFileString(watchLogPath);
          const watchLines = raw
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.length > 0)
            .map((line) => JSON.parse(line) as Record<string, unknown>);

          yield* Scope.close(sessionScope2, Exit.void);
          yield* Scope.close(layerScope, Exit.void);

          assert.isTrue(
            watchLines.some((entry) => entry.cmd === "track" && entry.lease_id === "lease-i12-2"),
          );
          assert.isFalse(
            watchLines.some((entry) => entry.cmd === "track" && entry.lease_id === "lease-i12-1"),
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "safepoint watcher rolls over on single tool completion before safepointPollMs and on periodic poll with no wakeup",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          // Case A: single tool completion before a long safepointPollMs (no TestClock advance).
          {
            const driver = ProviderDriverKind.make("claudeAgent");
            const instanceId = ProviderInstanceId.make("claude-inst");
            const threadId = ThreadId.make("thread-safepoint-event");
            const providerSessionId = ProviderSessionId.make("psess-safepoint-event");
            const providerThreadId = ProviderThreadId.make("pth-safepoint-event");
            const runId = RunId.make("run-safepoint-event");
            const attemptId = RunAttemptId.make("attempt-safepoint-event");
            const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId, runId });
            const turn1Id = ProviderTurnId.make("pturn-safepoint-event-1");
            const turn2Id = ProviderTurnId.make("pturn-safepoint-event-2");

            const rig = makeFakeCoordinatorRig();
            const factory = makeFakeInnerFactory({
              driver,
              instanceId,
              providerSessionId,
              supportsResumeTurn: true,
              timeline: rig.timeline,
              onCreated: (handle) => {
                if (handle.gen === 1) {
                  handle.safe = false;
                  handle.onStartTurn = () =>
                    Effect.sync(() => {
                      emit.turn(handle, turn1Id, "running");
                      emit.item(handle, turn1Id, {
                        id: TurnItemId.make("item-sp-a"),
                        type: "command_execution",
                        status: "running",
                        title: "sleep 1",
                        input: "sleep 1",
                        output: "",
                      });
                    });
                  handle.onInterrupt = () =>
                    Effect.sync(() => {
                      emit.turn(handle, turn1Id, "interrupted");
                      emit.terminal(handle, turn1Id, "interrupted");
                    });
                } else if (handle.gen === 2) {
                  handle.onResumeTurn = () =>
                    Effect.sync(() => {
                      emit.turn(handle, turn2Id, "running");
                      emit.terminal(handle, turn2Id, "completed", { runOrdinal: 2 });
                    });
                }
              },
            });

            const sessionScope = yield* Scope.make();
            const { proxy, observed } = yield* openProxyRig({
              launchHook: rig.coordinator,
              sessionScope,
              providerSessionId,
              threadId,
              driver,
              instanceId,
              model: "claude-sonnet",
              openInnerSession: factory.openInnerSession,
              safepointPollMs: 60_000,
            });
            const pThread = makeProviderThread({
              driver,
              instanceId,
              threadId,
              providerSessionId,
              providerThreadId,
              nativeId: "claude-sp-a",
            });
            yield* proxy.startTurn(
              makeTurnInput({
                driver,
                instanceId,
                threadId,
                providerThread: pThread,
                runId,
                attemptId,
              }),
            );
            yield* collectUntilMatch(observed, (list) =>
              list.some((e) => e.type === "turn_item.updated" && e.turnItem.status === "running"),
            );

            // Emit restart_required while unsafe; watcher probes once and waits on Queue.take(wakeup).
            yield* rig.emitRestartRequired({
              event: "restart_required",
              leaseId: "lease-1",
              leaseEpoch: 1,
              reason: "account_disabled",
              deadlineAtMs: (yield* Clock.currentTimeMillis) + 60_000,
            });
            yield* TestClock.adjust(Duration.millis(1));
            assert.strictEqual(factory.handles.length, 1);

            // Single completion wakeup BEFORE safepointPollMs elapses.
            factory.handles[0]!.safe = true;
            emit.item(factory.handles[0]!, turn1Id, {
              id: TurnItemId.make("item-sp-a"),
              type: "command_execution",
              status: "completed",
              title: "sleep 1",
              input: "sleep 1",
              output: "ok",
              exitCode: 0,
            });

            yield* collectUntilMatch(observed, (list) =>
              list.some((e) => e.type === "turn.terminal" && e.status === "completed"),
            );
            assert.strictEqual(factory.handles.length, 2);
            yield* Scope.close(sessionScope, Exit.void);
          }

          // Case B: isRolloverSafe flips to true without any event; periodic safepointPollMs triggers rollover.
          {
            const driver = ProviderDriverKind.make("codex");
            const instanceId = ProviderInstanceId.make("codex-inst");
            const threadId = ThreadId.make("thread-safepoint-poll");
            const providerSessionId = ProviderSessionId.make("psess-safepoint-poll");
            const providerThreadId = ProviderThreadId.make("pth-safepoint-poll");
            const runId = RunId.make("run-safepoint-poll");
            const attemptId = RunAttemptId.make("attempt-safepoint-poll");
            const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId, runId });
            const turn1Id = ProviderTurnId.make("pturn-safepoint-poll-1");
            const turn2Id = ProviderTurnId.make("pturn-safepoint-poll-2");

            const rig = makeFakeCoordinatorRig();
            const factory = makeFakeInnerFactory({
              driver,
              instanceId,
              providerSessionId,
              supportsResumeTurn: true,
              timeline: rig.timeline,
              onCreated: (handle) => {
                if (handle.gen === 1) {
                  handle.safe = false;
                  handle.onStartTurn = () =>
                    Effect.sync(() => {
                      emit.turn(handle, turn1Id, "running");
                    });
                  handle.onInterrupt = () =>
                    Effect.sync(() => {
                      emit.turn(handle, turn1Id, "interrupted");
                      emit.terminal(handle, turn1Id, "interrupted");
                    });
                } else if (handle.gen === 2) {
                  handle.onStartTurn = () =>
                    Effect.sync(() => {
                      emit.turn(handle, turn2Id, "running");
                      emit.terminal(handle, turn2Id, "completed", { runOrdinal: 2 });
                    });
                }
              },
            });

            const sessionScope = yield* Scope.make();
            const { proxy, observed } = yield* openProxyRig({
              launchHook: rig.coordinator,
              sessionScope,
              providerSessionId,
              threadId,
              driver,
              instanceId,
              model: "gpt-test",
              openInnerSession: factory.openInnerSession,
              safepointPollMs: 50,
            });
            const pThread = makeProviderThread({
              driver,
              instanceId,
              threadId,
              providerSessionId,
              providerThreadId,
              nativeId: "codex-sp-b",
            });
            yield* proxy.startTurn(
              makeTurnInput({
                driver,
                instanceId,
                threadId,
                providerThread: pThread,
                runId,
                attemptId,
              }),
            );
            yield* collectUntilMatch(observed, (list) =>
              list.some((e) => e.type === "provider_turn.updated" && e.providerTurn.id === turn1Id),
            );

            yield* rig.emitRestartRequired({
              event: "restart_required",
              leaseId: "lease-1",
              leaseEpoch: 1,
              reason: "account_disabled",
              deadlineAtMs: (yield* Clock.currentTimeMillis) + 60_000,
            });
            yield* TestClock.adjust(Duration.millis(60));
            assert.strictEqual(factory.handles.length, 1);

            // Flip safe=true without emitting any provider event; next poll interval must trigger rollover.
            factory.handles[0]!.safe = true;
            yield* TestClock.adjust(Duration.millis(60));
            yield* collectUntilMatch(observed, (list) =>
              list.some((e) => e.type === "turn.terminal" && e.status === "completed"),
            );
            assert.strictEqual(factory.handles.length, 2);
            yield* Scope.close(sessionScope, Exit.void);
          }
        }),
      ),
  );

  it.effect(
    "AntigravityAccountSwitchRecoveryWorker short-circuits when T3CODE_LAUNCH_HOOK is enabled",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let scheduled = false;
          const workerLayer = AntigravityAccountSwitchRecoveryWorker.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(SqlClient.SqlClient, {} as SqlClient.SqlClient),
                Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
                Layer.mock(ThreadManagement.ThreadManagementService)({}),
                Layer.mock(Orchestrator.OrchestratorV2)({
                  streamDomainEvents: Stream.die("must not subscribe when launchHook is enabled"),
                }),
                Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
                Layer.mock(Scheduler.Scheduler)({
                  register: () =>
                    Effect.sync(() => {
                      scheduled = true;
                    }),
                }),
                Layer.mock(ServerSettings.ServerSettingsService)({}),
                Layer.succeed(
                  ServerConfig.ServerConfig,
                  {} as ServerConfig.ServerConfig["Service"],
                ),
                NodeServices.layer,
                NodeCrypto.layer,
              ),
            ),
          );
          yield* Layer.build(workerLayer).pipe(
            Effect.provideService(HostProcess.Environment, {
              [LAUNCH_HOOK_ENV]: "/usr/local/bin/example-hook",
            }),
          );
          assert.strictEqual(scheduled, false);
        }),
      ),
  );

  it.effect(
    "forwards idle stopped provider_session.updated events when no turn is active (#910)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make("codex");
          const instanceId = ProviderInstanceId.make("codex-inst");
          const providerSessionId = ProviderSessionId.make("psess-idle-stopped");
          const threadId = ThreadId.make("thread-idle-stopped");
          const providerThreadId = ProviderThreadId.make("pth-idle-stopped");
          const attemptId = RunAttemptId.make("attempt-idle-stopped");
          const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId });
          const turn1Id = ProviderTurnId.make("pturn-idle-stopped-1");

          const rig = makeFakeCoordinatorRig();
          const factory = makeFakeInnerFactory({
            driver,
            instanceId,
            providerSessionId,
            supportsResumeTurn: true,
            timeline: rig.timeline,
            onCreated: (handle) => {
              handle.onStartTurn = () =>
                Effect.sync(() => {
                  emit.turn(handle, turn1Id, "running");
                  emit.turn(handle, turn1Id, "completed");
                  emit.terminal(handle, turn1Id, "completed");
                });
            },
          });

          const sessionScope = yield* Effect.scope;
          const { proxy, observed } = yield* openProxyRig({
            launchHook: rig.coordinator,
            sessionScope,
            providerSessionId,
            threadId,
            driver,
            instanceId,
            model: "gpt-test",
            openInnerSession: factory.openInnerSession,
          });

          // Before any turn starts (activeTurn === null), an inner stopped event must be forwarded.
          Queue.offerUnsafe(factory.handles[0]!.events, {
            type: "provider_session.updated",
            driver,
            providerSession: {
              ...proxy.providerSession,
              status: "stopped",
              updatedAt: NOW,
            },
          });
          const beforeTurnEvents = yield* collectUntilMatch(observed, (list) =>
            list.some(
              (e) =>
                e.type === "provider_session.updated" && e.providerSession.status === "stopped",
            ),
          );
          assert.isTrue(
            beforeTurnEvents.some(
              (e) =>
                e.type === "provider_session.updated" && e.providerSession.status === "stopped",
            ),
          );

          // After a turn finishes (activeTurn returns to null), a subsequent idle stopped event must also be forwarded.
          const pThread = makeProviderThread({
            driver,
            instanceId,
            threadId,
            providerSessionId,
            providerThreadId,
            nativeId: "codex-idle-stopped-native",
          });
          yield* proxy.startTurn(
            makeTurnInput({
              driver,
              instanceId,
              threadId,
              providerThread: pThread,
              attemptId,
            }),
          );
          yield* collectUntilMatch(observed, (list) =>
            list.some((e) => e.type === "turn.terminal" && e.status === "completed"),
          );

          Queue.offerUnsafe(factory.handles[0]!.events, {
            type: "provider_session.updated",
            driver,
            providerSession: {
              ...proxy.providerSession,
              status: "stopped",
              updatedAt: NOW,
            },
          });
          const afterTurnEvents = yield* collectUntilMatch(observed, (list) =>
            list.some(
              (e) =>
                e.type === "provider_session.updated" && e.providerSession.status === "stopped",
            ),
          );
          assert.isTrue(
            afterTurnEvents.some(
              (e) =>
                e.type === "provider_session.updated" && e.providerSession.status === "stopped",
            ),
          );
        }),
      ),
  );

  it.effect(
    "Codex interrupted rollover resumes via startTurn with maintenance prompt ignoring turn_aborted notice",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          // Case A: graceful restart_required on Codex with continuation flags on original turnInput.
          {
            const driver = ProviderDriverKind.make("codex");
            const instanceId = ProviderInstanceId.make("codex-inst");
            const providerSessionId = ProviderSessionId.make("psess-codex-maint-a");
            const threadId = ThreadId.make("thread-codex-maint-a");
            const providerThreadId = ProviderThreadId.make("pth-codex-maint-a");
            const runId = RunId.make("run-codex-maint-a");
            const attemptId = RunAttemptId.make("attempt-codex-maint-a");
            const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId, runId });
            const turn1Id = ProviderTurnId.make("pturn-codex-maint-1");
            const turn2Id = ProviderTurnId.make("pturn-codex-maint-2");

            const rig = makeFakeCoordinatorRig();
            const factory = makeFakeInnerFactory({
              driver,
              instanceId,
              providerSessionId,
              supportsResumeTurn: true,
              timeline: rig.timeline,
              onCreated: (handle) => {
                if (handle.gen === 1) {
                  handle.onStartTurn = () =>
                    Effect.sync(() => {
                      emit.turn(handle, turn1Id, "running");
                    });
                  handle.onInterrupt = () =>
                    Effect.sync(() => {
                      emit.turn(handle, turn1Id, "interrupted");
                      emit.terminal(handle, turn1Id, "interrupted");
                    });
                } else if (handle.gen === 2) {
                  const completeSeg2 = () =>
                    Effect.sync(() => {
                      emit.turn(handle, turn2Id, "running");
                      emit.terminal(handle, turn2Id, "completed");
                    });
                  handle.onStartTurn = completeSeg2;
                  handle.onResumeTurn = completeSeg2;
                }
              },
            });

            const sessionScope = yield* Scope.make();
            const { proxy, observed } = yield* openProxyRig({
              launchHook: rig.coordinator,
              sessionScope,
              providerSessionId,
              threadId,
              driver,
              instanceId,
              model: "gpt-test",
              openInnerSession: factory.openInnerSession,
              safepointPollMs: 25,
            });

            const pThread = makeProviderThread({
              driver,
              instanceId,
              threadId,
              providerSessionId,
              providerThreadId,
              nativeId: "codex-maint-native-a",
            });
            const baseInput = makeTurnInput({
              driver,
              instanceId,
              threadId,
              providerThread: pThread,
              runId,
              attemptId,
              text: "Complete the multi-step task",
            });
            yield* proxy.startTurn({
              ...baseInput,
              resume: true,
              restartContinuationOfRunId: RunId.make("run-prior"),
              inlineContextLength: 12,
            });
            yield* collectUntilMatch(observed, (list) =>
              list.some((e) => e.type === "provider_turn.updated" && e.providerTurn.id === turn1Id),
            );

            yield* rig.emitRestartRequired({
              event: "restart_required",
              leaseId: "lease-1",
              leaseEpoch: 1,
              reason: "maintenance_restart",
              deadlineAtMs: undefined,
            });

            yield* collectUntilMatch(observed, (list) =>
              list.some((e) => e.type === "turn.terminal" && e.status === "completed"),
            );

            assert.strictEqual(factory.handles.length, 2);
            assert.strictEqual(factory.handles[1]!.resumedTurns.length, 0);
            assert.strictEqual(factory.handles[1]!.startedTurns.length, 1);
            const seg2Input = factory.handles[1]!.startedTurns[0]!;
            assert.strictEqual(seg2Input.providerTurnOrdinal, 2);
            assert.strictEqual(seg2Input.nativeThreadHasTurns, true);
            assert.isUndefined(seg2Input.resume);
            assert.isUndefined(seg2Input.restartContinuationOfRunId);
            assert.isUndefined(seg2Input.inlineContextLength);
            assert.deepStrictEqual(seg2Input.message.attachments, []);
            assert.match(seg2Input.message.text, /system maintenance/i);
            assert.match(seg2Input.message.text, /ignore/i);
            assert.match(seg2Input.message.text, /<turn_aborted>/);
            assert.match(seg2Input.message.text, /continue/i);
            assert.isFalse(/\baccount\b|\bswitch/i.test(seg2Input.message.text));
            yield* Scope.close(sessionScope, Exit.void);
          }

          // Case B: deadline-interrupted Codex rollover followed by promptDropped usage_limit keeps maintenance prompt.
          {
            const driver = ProviderDriverKind.make("codex");
            const instanceId = ProviderInstanceId.make("codex-inst");
            const providerSessionId = ProviderSessionId.make("psess-codex-maint-b");
            const threadId = ThreadId.make("thread-codex-maint-b");
            const providerThreadId = ProviderThreadId.make("pth-codex-maint-b");
            const runId = RunId.make("run-codex-maint-b");
            const attemptId = RunAttemptId.make("attempt-codex-maint-b");
            const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId, runId });
            const turn1Id = ProviderTurnId.make("pturn-codex-maint-b1");
            const turn2Id = ProviderTurnId.make("pturn-codex-maint-b2");
            const turn3Id = ProviderTurnId.make("pturn-codex-maint-b3");

            const rig = makeFakeCoordinatorRig();
            const factory = makeFakeInnerFactory({
              driver,
              instanceId,
              providerSessionId,
              supportsResumeTurn: true,
              timeline: rig.timeline,
              onCreated: (handle) => {
                if (handle.gen === 1) {
                  handle.safe = false;
                  handle.onStartTurn = () =>
                    Effect.sync(() => {
                      emit.turn(handle, turn1Id, "running");
                    });
                  handle.onInterrupt = () =>
                    Effect.sync(() => {
                      emit.terminal(handle, turn1Id, "interrupted");
                    });
                } else if (handle.gen === 2) {
                  const failSeg2Dropped = () =>
                    Effect.sync(() => {
                      emit.turn(handle, turn2Id, "running");
                      emit.terminal(handle, turn2Id, "failed", {
                        failure: makeProviderFailure({ class: "usage_limit", retryable: true }),
                        failureItemOrdinal: 201,
                        promptDropped: true,
                      });
                    });
                  handle.onStartTurn = failSeg2Dropped;
                  handle.onResumeTurn = failSeg2Dropped;
                } else if (handle.gen === 3) {
                  const completeSeg3 = () =>
                    Effect.sync(() => {
                      emit.turn(handle, turn3Id, "running");
                      emit.terminal(handle, turn3Id, "completed");
                    });
                  handle.onStartTurn = completeSeg3;
                  handle.onResumeTurn = completeSeg3;
                }
              },
            });

            const sessionScope = yield* Scope.make();
            const { proxy, observed } = yield* openProxyRig({
              launchHook: rig.coordinator,
              sessionScope,
              providerSessionId,
              threadId,
              driver,
              instanceId,
              model: "gpt-test",
              openInnerSession: factory.openInnerSession,
              safepointPollMs: 25,
            });

            const pThread = makeProviderThread({
              driver,
              instanceId,
              threadId,
              providerSessionId,
              providerThreadId,
              nativeId: "codex-maint-native-b",
            });
            yield* proxy.startTurn(
              makeTurnInput({
                driver,
                instanceId,
                threadId,
                providerThread: pThread,
                runId,
                attemptId,
              }),
            );
            yield* collectUntilMatch(observed, (list) =>
              list.some((e) => e.type === "provider_turn.updated" && e.providerTurn.id === turn1Id),
            );

            const handled = yield* rig.emitRestartDeadline({
              event: "restart_required",
              leaseId: "lease-1",
              leaseEpoch: 1,
              reason: "deadline_cutoff",
              deadlineAtMs: yield* Clock.currentTimeMillis,
            });
            assert.strictEqual(handled, true);

            yield* collectUntilMatch(observed, (list) =>
              list.some((e) => e.type === "turn.terminal" && e.status === "completed"),
            );
            assert.strictEqual(factory.handles.length, 3);
            assert.strictEqual(factory.handles[2]!.resumedTurns.length, 0);
            assert.strictEqual(factory.handles[2]!.startedTurns.length, 1);
            assert.match(factory.handles[2]!.startedTurns[0]!.message.text, /system maintenance/i);
            assert.match(factory.handles[2]!.startedTurns[0]!.message.text, /<turn_aborted>/);
            yield* Scope.close(sessionScope, Exit.void);
          }
        }),
      ),
  );

  it.effect(
    "Antigravity suppresses spurious outgoing proxy authentication errors once restart is pending or rollover is active",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const spuriousProxyAuthText =
            '\n⚠ agent executor error: generating and executing: request failed: Post "https://example.invalid/v1internal:streamGenerateContent?alt=sse": Proxy Authentication Required\n';
          const normalDiscussionText =
            "Investigating the 407 Proxy Authentication Required response from the proxy.";

          // Case A: pendingRestart armed while rolloverState is idle (zero-grace mid-tool race).
          {
            const driver = ProviderDriverKind.make("antigravity");
            const instanceId = ProviderInstanceId.make("agy-inst");
            const providerSessionId = ProviderSessionId.make("psess-agy-407-a");
            const threadId = ThreadId.make("thread-agy-407-a");
            const providerThreadId = ProviderThreadId.make("pth-agy-407-a");
            const runId = RunId.make("run-agy-407-a");
            const attemptId = RunAttemptId.make("attempt-agy-407-a");
            const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId, runId });
            const turn1Id = ProviderTurnId.make("pturn-agy-407-1");
            const turn2Id = ProviderTurnId.make("pturn-agy-407-2");

            const rig = makeFakeCoordinatorRig();
            const factory = makeFakeInnerFactory({
              driver,
              instanceId,
              providerSessionId,
              supportsResumeTurn: false,
              timeline: rig.timeline,
              onCreated: (handle) => {
                if (handle.gen === 1) {
                  handle.safe = false;
                  handle.onStartTurn = () =>
                    Effect.sync(() => {
                      emit.turn(handle, turn1Id, "running");
                      emit.item(handle, turn1Id, {
                        id: TurnItemId.make("item-agy-cmd-1"),
                        type: "command_execution",
                        status: "running",
                        title: "sleep 1",
                        input: "sleep 1",
                        output: "",
                      });
                    });
                  handle.onInterrupt = () =>
                    Effect.sync(() => {
                      emit.terminal(handle, turn1Id, "interrupted");
                    });
                } else if (handle.gen === 2) {
                  handle.onStartTurn = () =>
                    Effect.sync(() => {
                      emit.turn(handle, turn2Id, "running");
                      Queue.offerUnsafe(handle.events, {
                        type: "message.updated",
                        driver,
                        message: {
                          createdBy: "agent",
                          creationSource: "provider",
                          id: MessageId.make("msg-agy-seg2"),
                          threadId,
                          runId,
                          nodeId: NodeId.make("node-2"),
                          role: "assistant",
                          text: "Task completed cleanly.",
                          attachments: [],
                          streaming: false,
                          createdAt: NOW,
                          updatedAt: NOW,
                        },
                      });
                      emit.terminal(handle, turn2Id, "completed");
                    });
                }
              },
            });

            const sessionScope = yield* Scope.make();
            const { proxy, observed } = yield* openProxyRig({
              launchHook: rig.coordinator,
              sessionScope,
              providerSessionId,
              threadId,
              driver,
              instanceId,
              model: "gemini-test",
              openInnerSession: factory.openInnerSession,
              safepointPollMs: 50,
            });

            const pThread = makeProviderThread({
              driver,
              instanceId,
              threadId,
              providerSessionId,
              providerThreadId,
              nativeId: "agy-407-native-a",
            });
            yield* proxy.startTurn(
              makeTurnInput({
                driver,
                instanceId,
                threadId,
                providerThread: pThread,
                runId,
                attemptId,
              }),
            );
            yield* collectUntilMatch(observed, (list) =>
              list.some((e) => e.type === "turn_item.updated" && e.turnItem.status === "running"),
            );

            yield* rig.emitRestartRequired({
              event: "restart_required",
              leaseId: "lease-1",
              leaseEpoch: 1,
              reason: "credentials_changed",
              deadlineAtMs: undefined,
            });

            // Outgoing process finishes tool and hits revoked proxy before safepoint rollover runs.
            Queue.offerUnsafe(factory.handles[0]!.events, {
              type: "message.updated",
              driver,
              message: {
                createdBy: "agent",
                creationSource: "provider",
                id: MessageId.make("msg-agy-spurious-407"),
                threadId,
                runId,
                nodeId: NodeId.make("node-spurious"),
                role: "assistant",
                text: spuriousProxyAuthText,
                attachments: [],
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            });
            emit.item(factory.handles[0]!, turn1Id, {
              id: TurnItemId.make("item-agy-spurious-407"),
              type: "assistant_message",
              status: "completed",
              nodeId: NodeId.make("node-spurious"),
              ordinal: 2,
              title: null,
              messageId: MessageId.make("msg-agy-spurious-407"),
              text: spuriousProxyAuthText,
              streaming: false,
            });
            emit.item(factory.handles[0]!, turn1Id, {
              id: TurnItemId.make("item-agy-err-407"),
              type: "error",
              status: "failed",
              nodeId: NodeId.make("node-err"),
              ordinal: 3,
              title: null,
              failure: makeProviderFailure({
                class: "provider_error",
                message: "407 Proxy Authentication Required",
              }),
            });
            // Ordinary assistant prose mentioning 407 must NOT be suppressed.
            Queue.offerUnsafe(factory.handles[0]!.events, {
              type: "message.updated",
              driver,
              message: {
                createdBy: "agent",
                creationSource: "provider",
                id: MessageId.make("msg-agy-normal"),
                threadId,
                runId,
                nodeId: NodeId.make("node-normal"),
                role: "assistant",
                text: normalDiscussionText,
                attachments: [],
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            });

            factory.handles[0]!.safe = true;
            emit.item(factory.handles[0]!, turn1Id, {
              id: TurnItemId.make("item-agy-cmd-1"),
              type: "command_execution",
              status: "completed",
              title: "sleep 1",
              input: "sleep 1",
              output: "done",
              exitCode: 0,
            });

            const events = yield* collectUntilMatch(observed, (list) =>
              list.some((e) => e.type === "turn.terminal" && e.status === "completed"),
            );
            assert.isFalse(
              events.some(
                (e) =>
                  e.type === "message.updated" && e.message.text.includes("agent executor error"),
              ),
            );
            assert.isFalse(
              events.some(
                (e) =>
                  e.type === "turn_item.updated" &&
                  ((e.turnItem.type === "assistant_message" &&
                    e.turnItem.text.includes("agent executor error")) ||
                    (e.turnItem.type === "error" &&
                      e.turnItem.failure.message.includes("Proxy Authentication Required"))),
              ),
            );
            assert.isTrue(
              events.some(
                (e) => e.type === "message.updated" && e.message.text === normalDiscussionText,
              ),
            );
            assert.strictEqual(factory.handles.length, 2);
            yield* Scope.close(sessionScope, Exit.void);
          }

          // Case B: rollover teardown underway via emitRestartDeadline without prior pendingRestart.
          {
            const driver = ProviderDriverKind.make("antigravity");
            const instanceId = ProviderInstanceId.make("agy-inst");
            const providerSessionId = ProviderSessionId.make("psess-agy-407-b");
            const threadId = ThreadId.make("thread-agy-407-b");
            const providerThreadId = ProviderThreadId.make("pth-agy-407-b");
            const runId = RunId.make("run-agy-407-b");
            const attemptId = RunAttemptId.make("attempt-agy-407-b");
            const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId, runId });
            const turn1Id = ProviderTurnId.make("pturn-agy-407-b1");
            const turn2Id = ProviderTurnId.make("pturn-agy-407-b2");

            const rig = makeFakeCoordinatorRig();
            const factory = makeFakeInnerFactory({
              driver,
              instanceId,
              providerSessionId,
              supportsResumeTurn: false,
              timeline: rig.timeline,
              onCreated: (handle) => {
                if (handle.gen === 1) {
                  handle.safe = false;
                  handle.onStartTurn = () =>
                    Effect.sync(() => {
                      emit.turn(handle, turn1Id, "running");
                    });
                  handle.onInterrupt = () =>
                    Effect.sync(() => {
                      Queue.offerUnsafe(handle.events, {
                        type: "message.updated",
                        driver,
                        message: {
                          createdBy: "agent",
                          creationSource: "provider",
                          id: MessageId.make("msg-agy-407-teardown"),
                          threadId,
                          runId,
                          nodeId: NodeId.make("node-td"),
                          role: "assistant",
                          text: spuriousProxyAuthText,
                          attachments: [],
                          streaming: false,
                          createdAt: NOW,
                          updatedAt: NOW,
                        },
                      });
                      emit.item(handle, turn1Id, {
                        id: TurnItemId.make("item-agy-407-teardown"),
                        type: "assistant_message",
                        status: "completed",
                        nodeId: NodeId.make("node-td"),
                        ordinal: 2,
                        title: null,
                        messageId: MessageId.make("msg-agy-407-teardown"),
                        text: spuriousProxyAuthText,
                        streaming: false,
                      });
                      emit.terminal(handle, turn1Id, "interrupted");
                    });
                } else if (handle.gen === 2) {
                  handle.onStartTurn = () =>
                    Effect.sync(() => {
                      emit.turn(handle, turn2Id, "running");
                      emit.terminal(handle, turn2Id, "completed");
                    });
                }
              },
            });

            const sessionScope = yield* Scope.make();
            const { proxy, observed } = yield* openProxyRig({
              launchHook: rig.coordinator,
              sessionScope,
              providerSessionId,
              threadId,
              driver,
              instanceId,
              model: "gemini-test",
              openInnerSession: factory.openInnerSession,
            });

            const pThread = makeProviderThread({
              driver,
              instanceId,
              threadId,
              providerSessionId,
              providerThreadId,
              nativeId: "agy-407-native-b",
            });
            yield* proxy.startTurn(
              makeTurnInput({
                driver,
                instanceId,
                threadId,
                providerThread: pThread,
                runId,
                attemptId,
              }),
            );
            yield* collectUntilMatch(observed, (list) =>
              list.some((e) => e.type === "provider_turn.updated" && e.providerTurn.id === turn1Id),
            );

            const handled = yield* rig.emitRestartDeadline({
              event: "restart_required",
              leaseId: "lease-1",
              leaseEpoch: 1,
              reason: "deadline_cutoff",
              deadlineAtMs: yield* Clock.currentTimeMillis,
            });
            assert.strictEqual(handled, true);

            const events = yield* collectUntilMatch(observed, (list) =>
              list.some((e) => e.type === "turn.terminal" && e.status === "completed"),
            );
            assert.isFalse(
              events.some(
                (e) =>
                  e.type === "message.updated" && e.message.text.includes("agent executor error"),
              ),
            );
            assert.isFalse(
              events.some(
                (e) =>
                  e.type === "turn_item.updated" &&
                  e.turnItem.type === "assistant_message" &&
                  e.turnItem.text.includes("agent executor error"),
              ),
            );
            yield* Scope.close(sessionScope, Exit.void);
          }

          // Case C: normal session with no pending restart or rollover still forwards genuine errors.
          {
            const driver = ProviderDriverKind.make("antigravity");
            const instanceId = ProviderInstanceId.make("agy-inst");
            const providerSessionId = ProviderSessionId.make("psess-agy-407-c");
            const threadId = ThreadId.make("thread-agy-407-c");
            const providerThreadId = ProviderThreadId.make("pth-agy-407-c");
            const runId = RunId.make("run-agy-407-c");
            const attemptId = RunAttemptId.make("attempt-agy-407-c");
            const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId, runId });
            const turn1Id = ProviderTurnId.make("pturn-agy-407-c1");

            const rig = makeFakeCoordinatorRig();
            const factory = makeFakeInnerFactory({
              driver,
              instanceId,
              providerSessionId,
              supportsResumeTurn: false,
              timeline: rig.timeline,
              onCreated: (handle) => {
                handle.onStartTurn = () =>
                  Effect.sync(() => {
                    emit.turn(handle, turn1Id, "running");
                    Queue.offerUnsafe(handle.events, {
                      type: "message.updated",
                      driver,
                      message: {
                        createdBy: "agent",
                        creationSource: "provider",
                        id: MessageId.make("msg-agy-genuine-407"),
                        threadId,
                        runId,
                        nodeId: NodeId.make("node-gen"),
                        role: "assistant",
                        text: spuriousProxyAuthText,
                        attachments: [],
                        streaming: false,
                        createdAt: NOW,
                        updatedAt: NOW,
                      },
                    });
                    emit.terminal(handle, turn1Id, "completed");
                  });
              },
            });

            const sessionScope = yield* Scope.make();
            const { proxy, observed } = yield* openProxyRig({
              launchHook: rig.coordinator,
              sessionScope,
              providerSessionId,
              threadId,
              driver,
              instanceId,
              model: "gemini-test",
              openInnerSession: factory.openInnerSession,
            });

            const pThread = makeProviderThread({
              driver,
              instanceId,
              threadId,
              providerSessionId,
              providerThreadId,
              nativeId: "agy-407-native-c",
            });
            yield* proxy.startTurn(
              makeTurnInput({
                driver,
                instanceId,
                threadId,
                providerThread: pThread,
                runId,
                attemptId,
              }),
            );
            const events = yield* collectUntilMatch(observed, (list) =>
              list.some((e) => e.type === "turn.terminal" && e.status === "completed"),
            );
            assert.isTrue(
              events.some(
                (e) => e.type === "message.updated" && e.message.text === spuriousProxyAuthText,
              ),
            );
            yield* Scope.close(sessionScope, Exit.void);
          }
        }),
      ),
  );

  it.effect(
    "defers graceful rollover while assistant_message or reasoning is streaming during a future deadline window, then rotates on finish or deadline",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          // Case A: streaming assistant_message defers rollover during grace window and rotates immediately on completion.
          {
            const driver = ProviderDriverKind.make("claudeAgent");
            const instanceId = ProviderInstanceId.make("claude-inst");
            const providerSessionId = ProviderSessionId.make("psess-grace-msg");
            const threadId = ThreadId.make("thread-grace-msg");
            const providerThreadId = ProviderThreadId.make("pth-grace-msg");
            const runId = RunId.make("run-grace-msg");
            const attemptId = RunAttemptId.make("attempt-grace-msg");
            const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId, runId });
            const turn1Id = ProviderTurnId.make("pturn-grace-msg-1");
            const turn2Id = ProviderTurnId.make("pturn-grace-msg-2");

            const rig = makeFakeCoordinatorRig();
            const factory = makeFakeInnerFactory({
              driver,
              instanceId,
              providerSessionId,
              supportsResumeTurn: true,
              timeline: rig.timeline,
              onCreated: (handle) => {
                if (handle.gen === 1) {
                  handle.onStartTurn = () =>
                    Effect.sync(() => {
                      emit.turn(handle, turn1Id, "running");
                      emit.item(handle, turn1Id, {
                        id: TurnItemId.make("item-stream-msg-1"),
                        type: "assistant_message",
                        status: "running",
                        title: null,
                        messageId: MessageId.make("msg-stream-1"),
                        text: "Streaming reply in progress...",
                        streaming: true,
                      });
                    });
                  handle.onInterrupt = () =>
                    Effect.sync(() => {
                      emit.terminal(handle, turn1Id, "interrupted");
                    });
                } else if (handle.gen === 2) {
                  handle.onResumeTurn = () =>
                    Effect.sync(() => {
                      emit.turn(handle, turn2Id, "running");
                      emit.terminal(handle, turn2Id, "completed");
                    });
                }
              },
            });

            const sessionScope = yield* Scope.make();
            const { proxy, observed } = yield* openProxyRig({
              launchHook: rig.coordinator,
              sessionScope,
              providerSessionId,
              threadId,
              driver,
              instanceId,
              model: "claude-sonnet",
              openInnerSession: factory.openInnerSession,
              safepointPollMs: 60_000,
            });

            const pThread = makeProviderThread({
              driver,
              instanceId,
              threadId,
              providerSessionId,
              providerThreadId,
              nativeId: "claude-grace-msg-native",
            });
            yield* proxy.startTurn(
              makeTurnInput({
                driver,
                instanceId,
                threadId,
                providerThread: pThread,
                runId,
                attemptId,
              }),
            );
            yield* collectUntilMatch(observed, (list) =>
              list.some(
                (e) =>
                  e.type === "turn_item.updated" &&
                  e.turnItem.type === "assistant_message" &&
                  e.turnItem.streaming,
              ),
            );

            yield* rig.emitRestartRequired({
              event: "restart_required",
              leaseId: "lease-1",
              leaseEpoch: 1,
              reason: "pool_rebalance",
              deadlineAtMs: (yield* Clock.currentTimeMillis) + 300_000,
            });
            yield* TestClock.adjust(Duration.millis(120));
            assert.strictEqual(factory.handles.length, 1);
            assert.strictEqual(factory.handles[0]!.interruptedTurns.length, 0);

            // Completing the streaming reply immediately wakes safepoint watcher without waiting for safepointPollMs.
            emit.item(factory.handles[0]!, turn1Id, {
              id: TurnItemId.make("item-stream-msg-1"),
              type: "assistant_message",
              status: "completed",
              title: null,
              messageId: MessageId.make("msg-stream-1"),
              text: "Streaming reply finished.",
              streaming: false,
            });

            yield* collectUntilMatch(observed, (list) =>
              list.some((e) => e.type === "turn.terminal" && e.status === "completed"),
            );
            assert.strictEqual(factory.handles.length, 2);
            yield* Scope.close(sessionScope, Exit.void);
          }

          // Case B: streaming reasoning defers rollover during grace window and still forces rotation at deadline.
          {
            const driver = ProviderDriverKind.make("claudeAgent");
            const instanceId = ProviderInstanceId.make("claude-inst");
            const providerSessionId = ProviderSessionId.make("psess-grace-reason");
            const threadId = ThreadId.make("thread-grace-reason");
            const providerThreadId = ProviderThreadId.make("pth-grace-reason");
            const runId = RunId.make("run-grace-reason");
            const attemptId = RunAttemptId.make("attempt-grace-reason");
            const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId, runId });
            const turn1Id = ProviderTurnId.make("pturn-grace-reason-1");
            const turn2Id = ProviderTurnId.make("pturn-grace-reason-2");

            const rig = makeFakeCoordinatorRig();
            const factory = makeFakeInnerFactory({
              driver,
              instanceId,
              providerSessionId,
              supportsResumeTurn: true,
              timeline: rig.timeline,
              onCreated: (handle) => {
                if (handle.gen === 1) {
                  handle.onStartTurn = () =>
                    Effect.sync(() => {
                      emit.turn(handle, turn1Id, "running");
                      emit.item(handle, turn1Id, {
                        id: TurnItemId.make("item-stream-reason-1"),
                        type: "reasoning",
                        status: "running",
                        title: "Thinking",
                        text: "Analyzing step...",
                        streaming: true,
                      });
                    });
                  handle.onInterrupt = () =>
                    Effect.sync(() => {
                      emit.terminal(handle, turn1Id, "interrupted");
                    });
                } else if (handle.gen === 2) {
                  handle.onResumeTurn = () =>
                    Effect.sync(() => {
                      emit.turn(handle, turn2Id, "running");
                      emit.terminal(handle, turn2Id, "completed");
                    });
                }
              },
            });

            const sessionScope = yield* Scope.make();
            const { proxy, observed } = yield* openProxyRig({
              launchHook: rig.coordinator,
              sessionScope,
              providerSessionId,
              threadId,
              driver,
              instanceId,
              model: "claude-sonnet",
              openInnerSession: factory.openInnerSession,
              safepointPollMs: 50,
            });

            const pThread = makeProviderThread({
              driver,
              instanceId,
              threadId,
              providerSessionId,
              providerThreadId,
              nativeId: "claude-grace-reason-native",
            });
            yield* proxy.startTurn(
              makeTurnInput({
                driver,
                instanceId,
                threadId,
                providerThread: pThread,
                runId,
                attemptId,
              }),
            );
            yield* collectUntilMatch(observed, (list) =>
              list.some(
                (e) =>
                  e.type === "turn_item.updated" &&
                  e.turnItem.type === "reasoning" &&
                  e.turnItem.streaming,
              ),
            );

            const deadlineAtMs = (yield* Clock.currentTimeMillis) + 300_000;
            yield* rig.emitRestartRequired({
              event: "restart_required",
              leaseId: "lease-1",
              leaseEpoch: 1,
              reason: "pool_rebalance",
              deadlineAtMs,
            });
            yield* TestClock.adjust(Duration.millis(120));
            assert.strictEqual(factory.handles.length, 1);
            assert.strictEqual(factory.handles[0]!.interruptedTurns.length, 0);

            const handled = yield* rig.emitRestartDeadline({
              event: "restart_required",
              leaseId: "lease-1",
              leaseEpoch: 1,
              reason: "pool_rebalance",
              deadlineAtMs,
            });
            assert.strictEqual(handled, true);

            yield* collectUntilMatch(observed, (list) =>
              list.some((e) => e.type === "turn.terminal" && e.status === "completed"),
            );
            assert.strictEqual(factory.handles.length, 2);
            yield* Scope.close(sessionScope, Exit.void);
          }

          // Case C: with no future deadline (deadlineAtMs: undefined), streaming assistant_message does not block rollover.
          {
            const driver = ProviderDriverKind.make("claudeAgent");
            const instanceId = ProviderInstanceId.make("claude-inst");
            const providerSessionId = ProviderSessionId.make("psess-nograce-msg");
            const threadId = ThreadId.make("thread-nograce-msg");
            const providerThreadId = ProviderThreadId.make("pth-nograce-msg");
            const runId = RunId.make("run-nograce-msg");
            const attemptId = RunAttemptId.make("attempt-nograce-msg");
            const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId, runId });
            const turn1Id = ProviderTurnId.make("pturn-nograce-msg-1");
            const turn2Id = ProviderTurnId.make("pturn-nograce-msg-2");

            const rig = makeFakeCoordinatorRig();
            const factory = makeFakeInnerFactory({
              driver,
              instanceId,
              providerSessionId,
              supportsResumeTurn: true,
              timeline: rig.timeline,
              onCreated: (handle) => {
                if (handle.gen === 1) {
                  handle.onStartTurn = () =>
                    Effect.sync(() => {
                      emit.turn(handle, turn1Id, "running");
                      emit.item(handle, turn1Id, {
                        id: TurnItemId.make("item-nograce-msg-1"),
                        type: "assistant_message",
                        status: "running",
                        title: null,
                        messageId: MessageId.make("msg-nograce-1"),
                        text: "Partial streaming output...",
                        streaming: true,
                      });
                    });
                  handle.onInterrupt = () =>
                    Effect.sync(() => {
                      emit.terminal(handle, turn1Id, "interrupted");
                    });
                } else if (handle.gen === 2) {
                  handle.onResumeTurn = () =>
                    Effect.sync(() => {
                      emit.turn(handle, turn2Id, "running");
                      emit.terminal(handle, turn2Id, "completed");
                    });
                }
              },
            });

            const sessionScope = yield* Scope.make();
            const { proxy, observed } = yield* openProxyRig({
              launchHook: rig.coordinator,
              sessionScope,
              providerSessionId,
              threadId,
              driver,
              instanceId,
              model: "claude-sonnet",
              openInnerSession: factory.openInnerSession,
              safepointPollMs: 50,
            });

            const pThread = makeProviderThread({
              driver,
              instanceId,
              threadId,
              providerSessionId,
              providerThreadId,
              nativeId: "claude-nograce-msg-native",
            });
            yield* proxy.startTurn(
              makeTurnInput({
                driver,
                instanceId,
                threadId,
                providerThread: pThread,
                runId,
                attemptId,
              }),
            );
            yield* collectUntilMatch(observed, (list) =>
              list.some(
                (e) =>
                  e.type === "turn_item.updated" &&
                  e.turnItem.type === "assistant_message" &&
                  e.turnItem.streaming,
              ),
            );

            yield* rig.emitRestartRequired({
              event: "restart_required",
              leaseId: "lease-1",
              leaseEpoch: 1,
              reason: "emergency_revocation",
              deadlineAtMs: undefined,
            });

            yield* collectUntilMatch(observed, (list) =>
              list.some((e) => e.type === "turn.terminal" && e.status === "completed"),
            );
            assert.strictEqual(factory.handles.length, 2);
            yield* Scope.close(sessionScope, Exit.void);
          }
        }),
      ),
  );

  it.effect("offers the optional members that the provider session has, and no others", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("inst-members");
      const providerSessionId = ProviderSessionId.make("psess-members");
      const threadId = ThreadId.make("thread-members");
      const driver = ProviderDriverKind.make("claudeAgent");
      const providerThread = makeProviderThread({
        driver,
        instanceId,
        threadId,
        providerSessionId,
        providerThreadId: ProviderThreadId.make("pth-members"),
        nativeId: "native-members",
      });
      const retried: Array<string> = [];
      const members: Partial<ProviderAdapter.ProviderAdapterSessionRuntime> = {
        reportsSteerAcceptance: true,
        closeSessionOnStop: true,
        prefersMessageReferences: true,
        programReplaced: Effect.succeed(true),
        releaseOnNetworkChange: Effect.succeed(true),
        owesBackgroundWake: (thread) => Effect.succeed(thread.id === providerThread.id),
        isThreadArchived: (thread) => thread.id === providerThread.id,
        retryRestartLoad: ({ retryRunId }) => Effect.sync(() => void retried.push(retryRunId)),
      };
      const open = (offered: typeof members) => {
        const rig = makeFakeCoordinatorRig();
        return Effect.gen(function* () {
          return yield* openSessionWithLaunchHookRollover({
            launchHook: rig.coordinator,
            sessionScope: yield* Effect.scope,
            providerSessionId,
            threadId,
            driver,
            modelSelection: { instanceId, model: "claude-sonnet" },
            cwd: "/tmp/workspace",
            openInnerSession: makeFakeInnerFactory({
              driver,
              instanceId,
              providerSessionId,
              supportsResumeTurn: true,
              timeline: rig.timeline,
              members: offered,
            }).openInnerSession,
          });
        });
      };

      const bare = yield* open({});
      for (const name of Object.keys(members)) assert.notProperty(bare, name);

      const proxy = yield* open(members);
      assert.isTrue(proxy.reportsSteerAcceptance);
      assert.isTrue(proxy.closeSessionOnStop);
      assert.isTrue(proxy.prefersMessageReferences);
      assert.isTrue(yield* proxy.programReplaced!);
      assert.isTrue(yield* proxy.releaseOnNetworkChange!);
      assert.isTrue(yield* proxy.owesBackgroundWake!(providerThread));
      assert.isTrue(proxy.isThreadArchived!(providerThread));
      yield* proxy.retryRestartLoad!({
        providerThread,
        runId: RunId.make("run-failed"),
        retryRunId: RunId.make("run-retry"),
      });
      assert.deepStrictEqual(retried, ["run-retry"]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "issues #914, #915, #917, #920: clean Stop keeps session live, preserves opening/swapping deadlines, passes active turn config, and avoids empty resume replay",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make("claudeAgent");
          const instanceId = ProviderInstanceId.make("claude-rattle-fixes");
          const providerSessionId = ProviderSessionId.make("psess-rattle-fixes");
          const threadId = ThreadId.make("thread-rattle-fixes");
          const providerThreadId = ProviderThreadId.make("pth-rattle-fixes");
          const pThread = makeProviderThread({
            driver,
            instanceId,
            threadId,
            providerSessionId,
            providerThreadId,
            nativeId: "native-rattle-1",
          });

          // 1. User Stop during Interrupting settles cleanly without tearing down the session.
          {
            const rig = makeFakeCoordinatorRig();
            const interruptCalled = yield* Deferred.make<void>();
            const releaseInnerInterrupt = yield* Deferred.make<void>();
            const turn1Id = ProviderTurnId.make("pturn-914-1");
            const attempt1Id = RunAttemptId.make("attempt-914-1");
            const emit = makeProxyEvents({
              driver,
              threadId,
              providerThreadId,
              attemptId: attempt1Id,
            });
            const factory = makeFakeInnerFactory({
              driver,
              instanceId,
              providerSessionId,
              supportsResumeTurn: true,
              timeline: rig.timeline,
              onCreated: (handle) => {
                handle.onStartTurn = () => Effect.sync(() => emit.turn(handle, turn1Id, "running"));
                handle.onInterrupt = () =>
                  Deferred.succeed(interruptCalled, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseInnerInterrupt)),
                    Effect.andThen(
                      Effect.sync(() => emit.terminal(handle, turn1Id, "interrupted")),
                    ),
                  );
              },
            });
            const sessionScope = yield* Scope.make();
            const { proxy, observed } = yield* openProxyRig({
              launchHook: rig.coordinator,
              sessionScope,
              providerSessionId,
              threadId,
              driver,
              instanceId,
              model: "initial-model",
              cwd: "/tmp/initial-cwd",
              openInnerSession: factory.openInnerSession,
              safepointPollMs: 10,
            });
            yield* proxy.startTurn(
              makeTurnInput({
                driver,
                instanceId,
                threadId,
                providerThread: pThread,
                attemptId: attempt1Id,
              }),
            );
            yield* collectUntilMatch(observed, (list) =>
              list.some((e) => e.type === "provider_turn.updated"),
            );
            yield* rig.emitRestartRequired({
              event: "restart_required",
              leaseId: "lease-1",
              leaseEpoch: 1,
              reason: "graceful",
              deadlineAtMs: undefined,
            });
            yield* Deferred.await(interruptCalled);
            const stopFiber = yield* Effect.forkIn(
              proxy.interruptTurn({
                providerThread: pThread,
                providerTurnId: turn1Id,
                requestRuntimeRestart: true,
              }),
              sessionScope,
            );
            yield* Deferred.succeed(releaseInnerInterrupt, undefined);
            yield* Fiber.join(stopFiber);
            const events = yield* collectUntilMatch(observed, (list) =>
              list.some((e) => e.type === "turn.terminal"),
            );
            assert.isTrue(
              events.some((e) => e.type === "turn.terminal" && e.status === "interrupted"),
            );
            // Session was NOT torn down or reopened, and requestRuntimeRestart reached the adapter.
            assert.strictEqual(factory.handles.length, 1);
            assert.isFalse(rig.timeline.includes("closeInner:lease-1"));
            assert.isTrue(
              factory.handles[0]!.interruptedTurns.some(
                (req) => req.requestRuntimeRestart === true,
              ),
            );
            yield* Scope.close(sessionScope, Exit.void);
          }

          // 2. Mid-turn rollover passes active turn modelSelection/cwd/runtimePolicy,
          //    and a deadline arriving while gen 2 is opening triggers gen 3 immediately.
          {
            const rig = makeFakeCoordinatorRig();
            const turn1Id = ProviderTurnId.make("pturn-917-1");
            const turn2Id = ProviderTurnId.make("pturn-917-2");
            const turn3Id = ProviderTurnId.make("pturn-917-3");
            const attemptId = RunAttemptId.make("attempt-917");
            const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId });
            const factory = makeFakeInnerFactory({
              driver,
              instanceId,
              providerSessionId,
              supportsResumeTurn: true,
              timeline: rig.timeline,
              onCreated: (handle) => {
                if (handle.gen === 1) {
                  handle.onStartTurn = () =>
                    Effect.sync(() => {
                      emit.turn(handle, turn1Id, "running");
                      emit.terminal(handle, turn1Id, "failed", {
                        failure: makeProviderFailure({
                          class: "usage_limit",
                          message: "rate limited",
                          retryable: true,
                        }),
                      });
                    });
                } else if (handle.gen === 2) {
                  handle.onResumeTurn = () =>
                    Effect.sync(() => emit.turn(handle, turn2Id, "running"));
                  handle.onInterrupt = () =>
                    Effect.sync(() => emit.terminal(handle, turn2Id, "interrupted"));
                } else if (handle.gen === 3) {
                  // While gen 3 is still in Step 4 continuation (resumeTurn), fire its deadline!
                  handle.onResumeTurn = () =>
                    Effect.gen(function* () {
                      emit.turn(handle, turn3Id, "running");
                      const handled = yield* rig.emitRestartDeadline({
                        event: "restart_required",
                        leaseId: "lease-3",
                        leaseEpoch: 3,
                        reason: "step4_deadline",
                        deadlineAtMs: 0,
                      });
                      assert.strictEqual(handled, true);
                    });
                  handle.onInterrupt = () =>
                    Effect.sync(() => emit.terminal(handle, turn3Id, "interrupted"));
                } else if (handle.gen === 4) {
                  // At MAX_LAUNCH_HOOK_ROLLOVERS_PER_TURN (3), deadline returns false for fallback.
                  handle.onResumeTurn = () =>
                    Effect.gen(function* () {
                      const handledAtCap = yield* rig.emitRestartDeadline({
                        event: "restart_required",
                        leaseId: "lease-4",
                        leaseEpoch: 4,
                        reason: "at_cap_deadline",
                        deadlineAtMs: 0,
                      });
                      assert.strictEqual(handledAtCap, false);
                      emit.terminal(handle, ProviderTurnId.make("pturn-917-4"), "completed");
                    });
                }
              },
            });

            const wrappedOpenInner: typeof factory.openInnerSession = (args) =>
              factory.openInnerSession(args).pipe(
                Effect.tap(() =>
                  // While gen 2 is still opening (before inner_opened(2)), fire its deadline.
                  args.launchHookSession?.leaseId === "lease-2"
                    ? rig
                        .emitRestartDeadline({
                          event: "restart_required",
                          leaseId: "lease-2",
                          leaseEpoch: 2,
                          reason: "opening_deadline",
                          deadlineAtMs: 0,
                        })
                        .pipe(Effect.asVoid)
                    : Effect.void,
                ),
              );

            const sessionScope = yield* Scope.make();
            const { proxy, observed } = yield* openProxyRig({
              launchHook: rig.coordinator,
              sessionScope,
              providerSessionId,
              threadId,
              driver,
              instanceId,
              model: "initial-model",
              cwd: "/tmp/initial-cwd",
              openInnerSession: wrappedOpenInner,
            });
            const turnInput = {
              ...makeTurnInput({
                driver,
                instanceId,
                threadId,
                providerThread: pThread,
                attemptId,
              }),
              modelSelection: { instanceId, model: "active-turn-model" },
              runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
                runtimeMode: "approval-required",
                interactionMode: "plan",
                cwd: "/tmp/active-turn-cwd",
              }),
            };
            yield* proxy.startTurn(turnInput);
            yield* collectUntilMatch(observed, (list) =>
              list.some((e) => e.type === "turn.terminal" && e.status === "completed"),
            );

            // Gen 2 prepared and opened with active turn's modelSelection, cwd, and runtimePolicy.
            assert.strictEqual(rig.preparedInputs[1]!.modelSelection.model, "active-turn-model");
            assert.strictEqual(rig.preparedInputs[1]!.cwd, "/tmp/active-turn-cwd");
            assert.strictEqual(
              factory.handles[1]!.receivedModelSelection?.model,
              "active-turn-model",
            );
            assert.strictEqual(
              factory.handles[1]!.receivedRuntimePolicy?.runtimeMode,
              "approval-required",
            );
            assert.strictEqual(
              factory.handles[1]!.receivedRuntimePolicy?.cwd,
              "/tmp/active-turn-cwd",
            );
            // Gen 2 opening deadline -> gen 3 (after gen 2's running turn was cleanly interrupted),
            // and gen 3 Step-4 deadline -> gen 4.
            assert.strictEqual(factory.handles.length, 4);
            assert.strictEqual(factory.handles[1]!.interruptedTurns.length, 1);
            assert.strictEqual(factory.handles[2]!.interruptedTurns.length, 1);
            yield* Scope.close(sessionScope, Exit.void);
          }

          // 3. resumeTurn hitting usage_limit with broken thread forwards failure without empty replay.
          {
            const rig = makeFakeCoordinatorRig();
            const turnId = ProviderTurnId.make("pturn-920-1");
            const attemptId = RunAttemptId.make("attempt-920");
            const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId });
            const factory = makeFakeInnerFactory({
              driver,
              instanceId,
              providerSessionId,
              supportsResumeTurn: true,
              timeline: rig.timeline,
              onCreated: (handle) => {
                handle.onResumeTurn = () =>
                  Effect.sync(() => {
                    emit.terminal(handle, turnId, "failed", {
                      threadDisposition: "broken",
                      failure: makeProviderFailure({
                        class: "usage_limit",
                        message: "rate limited on broken thread",
                        retryable: true,
                      }),
                    });
                  });
              },
            });
            const sessionScope = yield* Scope.make();
            const { proxy, observed } = yield* openProxyRig({
              launchHook: rig.coordinator,
              sessionScope,
              providerSessionId,
              threadId,
              driver,
              instanceId,
              openInnerSession: factory.openInnerSession,
            });
            const baseInput = makeTurnInput({
              driver,
              instanceId,
              threadId,
              providerThread: pThread,
              attemptId,
            });
            yield* proxy.resumeTurn!({
              ...baseInput,
              messageId: baseInput.message.messageId,
            });
            const events = yield* collectUntilMatch(observed, (list) =>
              list.some((e) => e.type === "turn.terminal"),
            );
            assert.isTrue(events.some((e) => e.type === "turn.terminal" && e.status === "failed"));
            assert.strictEqual(factory.handles.length, 1);
            assert.strictEqual(factory.handles[0]!.startedTurns.length, 0);
            yield* Scope.close(sessionScope, Exit.void);
          }

          // 4. Initial-open deadline replaces the expired lease before any turn starts;
          //    startTurn emitting running before delivering the prompt is not interrupted mid-send,
          //    and spurious wakeups before a replacement turn emits running do not tear it down.
          {
            const rig = makeFakeCoordinatorRig();
            const turn3Id = ProviderTurnId.make("pturn-init-dl-3");
            const turn4Id = ProviderTurnId.make("pturn-init-dl-4");
            const attemptId = RunAttemptId.make("attempt-init-dl");
            const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId });
            const releaseGen4Running = yield* Deferred.make<void>();
            const gen4ResumeStarted = yield* Deferred.make<void>();
            let promptOfferFinished = false;
            const factory = makeFakeInnerFactory({
              driver,
              instanceId,
              providerSessionId,
              supportsResumeTurn: true,
              timeline: rig.timeline,
              onCreated: (handle) => {
                if (handle.gen === 3) {
                  // Simulate ClaudeAdapter ordering: emits `running` before delivering the prompt.
                  handle.onStartTurn = () =>
                    Effect.gen(function* () {
                      emit.turn(handle, turn3Id, "running");
                      yield* rig.emitRestartRequired({
                        event: "restart_required",
                        leaseId: "lease-3",
                        leaseEpoch: 3,
                        reason: "during_start",
                        deadlineAtMs: undefined,
                      });
                      promptOfferFinished = true;
                    });
                  handle.onInterrupt = () =>
                    Effect.sync(() => {
                      assert.isTrue(promptOfferFinished);
                      emit.terminal(handle, turn3Id, "interrupted");
                    });
                } else if (handle.gen === 4) {
                  handle.onResumeTurn = () =>
                    Deferred.succeed(gen4ResumeStarted, undefined).pipe(
                      Effect.andThen(
                        Effect.forkIn(
                          Deferred.await(releaseGen4Running).pipe(
                            Effect.andThen(
                              Effect.sync(() => emit.turn(handle, turn4Id, "running")),
                            ),
                          ),
                          sessionScope,
                        ),
                      ),
                      Effect.asVoid,
                    );
                  handle.onInterrupt = () =>
                    Effect.sync(() => emit.terminal(handle, turn4Id, "interrupted"));
                } else if (handle.gen === 5) {
                  handle.onResumeTurn = () =>
                    Effect.sync(() =>
                      emit.terminal(handle, ProviderTurnId.make("pturn-init-dl-5"), "completed"),
                    );
                }
              },
            });
            const sessionScope = yield* Scope.make();
            const wrappedOpenInner: typeof factory.openInnerSession = (args) =>
              factory.openInnerSession(args).pipe(
                Effect.tap(() =>
                  args.launchHookSession?.leaseId === "lease-1" ||
                  args.launchHookSession?.leaseId === "lease-2" ||
                  args.launchHookSession?.leaseId === "lease-4"
                    ? rig
                        .emitRestartDeadline({
                          event: "restart_required",
                          leaseId: args.launchHookSession.leaseId,
                          leaseEpoch: args.launchHookSession.leaseEpoch,
                          reason: "open_deadline",
                          deadlineAtMs: 0,
                        })
                        .pipe(Effect.tap((handled) => Effect.sync(() => assert.isTrue(handled))))
                    : Effect.void,
                ),
              );
            const proxy = yield* openSessionWithLaunchHookRollover({
              launchHook: rig.coordinator,
              sessionScope,
              providerSessionId,
              threadId,
              driver,
              modelSelection: { instanceId, model: "test-model" },
              cwd: "/tmp/workspace",
              openInnerSession: wrappedOpenInner,
              safepointPollMs: 15,
              interruptTimeoutMs: 5_000,
            });
            assert.strictEqual(factory.handles.length, 3);
            assert.deepStrictEqual(
              rig.releases.map((release) => release.leaseId),
              ["lease-1", "lease-2"],
            );
            const observed = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
            yield* Stream.runForEach(proxy.events, (e) => Queue.offer(observed, e)).pipe(
              Effect.forkIn(sessionScope),
            );
            yield* proxy.startTurn(
              makeTurnInput({
                driver,
                instanceId,
                threadId,
                providerThread: pThread,
                attemptId,
              }),
            );
            yield* Deferred.await(gen4ResumeStarted);
            yield* rig.emitRestartRequired({
              event: "restart_required",
              leaseId: "lease-4",
              leaseEpoch: 4,
              reason: "spurious_wakeup",
              deadlineAtMs: 0,
            });
            yield* TestClock.adjust(Duration.millis(30));
            assert.strictEqual(factory.handles.length, 4);
            yield* Deferred.succeed(releaseGen4Running, undefined);
            yield* collectUntilMatch(observed, (list) =>
              list.some((e) => e.type === "turn.terminal" && e.status === "completed"),
            );
            assert.strictEqual(factory.handles.length, 5);
            assert.strictEqual(factory.handles[2]!.interruptedTurns.length, 1);
            assert.strictEqual(factory.handles[3]!.interruptedTurns.length, 1);
            yield* Scope.close(sessionScope, Exit.void);
          }

          // 5. resumeTurn settling failed (non-usage-limit) with broken thread during restart
          //    preserves the original failure message and broken threadDisposition.
          {
            const rig = makeFakeCoordinatorRig();
            const turnId = ProviderTurnId.make("pturn-920-broken-restart");
            const attemptId = RunAttemptId.make("attempt-920-broken-restart");
            const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId });
            const factory = makeFakeInnerFactory({
              driver,
              instanceId,
              providerSessionId,
              supportsResumeTurn: true,
              timeline: rig.timeline,
              onCreated: (handle) => {
                handle.onResumeTurn = () => Effect.sync(() => emit.turn(handle, turnId, "running"));
                handle.onInterrupt = () =>
                  Effect.sync(() => {
                    emit.terminal(handle, turnId, "failed", {
                      threadDisposition: "broken",
                      failure: makeProviderFailure({
                        class: "provider_error",
                        message: "corrupt native thread state",
                        retryable: false,
                      }),
                    });
                  });
              },
            });
            const sessionScope = yield* Scope.make();
            const { proxy, observed } = yield* openProxyRig({
              launchHook: rig.coordinator,
              sessionScope,
              providerSessionId,
              threadId,
              driver,
              instanceId,
              openInnerSession: factory.openInnerSession,
              safepointPollMs: 10,
            });
            const baseInput = makeTurnInput({
              driver,
              instanceId,
              threadId,
              providerThread: pThread,
              attemptId,
            });
            yield* proxy.resumeTurn!({
              ...baseInput,
              messageId: baseInput.message.messageId,
            });
            yield* collectUntilMatch(observed, (list) =>
              list.some((e) => e.type === "provider_turn.updated"),
            );
            yield* rig.emitRestartRequired({
              event: "restart_required",
              leaseId: "lease-1",
              leaseEpoch: 1,
              reason: "rebalance",
              deadlineAtMs: undefined,
            });
            const events = yield* collectUntilMatch(observed, (list) =>
              list.some((e) => e.type === "turn.terminal"),
            );
            const terminal = events.find(
              (
                e,
              ): e is Extract<
                ProviderAdapter.ProviderAdapterEvent,
                { type: "turn.terminal"; status: "failed" }
              > => e.type === "turn.terminal" && e.status === "failed",
            );
            assert.isDefined(terminal);
            assert.strictEqual(terminal.threadDisposition, "broken");
            assert.strictEqual(terminal.failure.message, "corrupt native thread state");
            assert.strictEqual(factory.handles.length, 1);
            yield* Scope.close(sessionScope, Exit.void);
          }
        }),
      ),
  );

  it.effect(
    "defers live restart_deadline and restart_required while startTurn or resumeTurn is still in flight",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("claudeAgent");
        const instanceId = ProviderInstanceId.make("claude-live-start");
        const providerSessionId = ProviderSessionId.make("psess-live-start");
        const threadId = ThreadId.make("thread-live-start");
        const providerThreadId = ProviderThreadId.make("pth-live-start");
        const pThread = makeProviderThread({
          driver,
          instanceId,
          threadId,
          providerSessionId,
          providerThreadId,
          nativeId: "claude-native-live-start",
        });

        const runInFlightCase = (spec: {
          readonly label: string;
          readonly mode: "startTurn" | "resumeTurn";
          readonly runningBeforeSuspend: boolean;
          readonly trigger: "deadline" | "graceful";
        }) =>
          Effect.gen(function* () {
            const rig = makeFakeCoordinatorRig();
            const turn1Id = ProviderTurnId.make(`pturn-${spec.label}-1`);
            const turn2Id = ProviderTurnId.make(`pturn-${spec.label}-2`);
            const attemptId = RunAttemptId.make(`attempt-${spec.label}`);
            const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId });
            const suspended = yield* Deferred.make<void>();
            const allowFinish = yield* Deferred.make<void>();
            let startFinished = false;
            let interruptedEarly = false;
            let closedEarly = false;

            const factory = makeFakeInnerFactory({
              driver,
              instanceId,
              providerSessionId,
              supportsResumeTurn: true,
              timeline: rig.timeline,
              onCreated: (handle) => {
                if (handle.gen === 1) {
                  const emitRunning = () => emit.turn(handle, turn1Id, "running");
                  const inFlightStart = () =>
                    Effect.gen(function* () {
                      if (spec.runningBeforeSuspend) emitRunning();
                      yield* Deferred.succeed(suspended, undefined);
                      yield* Deferred.await(allowFinish);
                      if (rig.timeline.includes("closeInner:lease-1")) {
                        closedEarly = true;
                        return;
                      }
                      if (!spec.runningBeforeSuspend) emitRunning();
                      startFinished = true;
                    });
                  if (spec.mode === "startTurn") {
                    handle.onStartTurn = inFlightStart;
                  } else {
                    handle.onResumeTurn = inFlightStart;
                  }
                  handle.onInterrupt = () =>
                    Effect.sync(() => {
                      if (!startFinished) interruptedEarly = true;
                      emit.terminal(handle, turn1Id, "interrupted");
                    });
                } else if (handle.gen === 2) {
                  handle.onResumeTurn = () =>
                    Effect.sync(() => emit.terminal(handle, turn2Id, "completed"));
                }
              },
            });

            const sessionScope = yield* Scope.make();
            const { proxy, observed } = yield* openProxyRig({
              launchHook: rig.coordinator,
              sessionScope,
              providerSessionId,
              threadId,
              driver,
              instanceId,
              openInnerSession: factory.openInnerSession,
              safepointPollMs: 15,
              interruptTimeoutMs: 5_000,
            });

            const baseInput = makeTurnInput({
              driver,
              instanceId,
              threadId,
              providerThread: pThread,
              attemptId,
            });
            const startFiber = yield* Effect.forkIn(
              spec.mode === "startTurn"
                ? proxy.startTurn(baseInput)
                : proxy.resumeTurn!({
                    ...baseInput,
                    messageId: baseInput.message.messageId,
                  }),
              sessionScope,
            );
            yield* Deferred.await(suspended);
            if (spec.runningBeforeSuspend) {
              yield* collectUntilMatch(observed, (list) =>
                list.some(
                  (e) => e.type === "provider_turn.updated" && e.providerTurn.id === turn1Id,
                ),
              );
            }

            let deadlineFiber: Fiber.Fiber<boolean, never> | undefined = undefined;
            if (spec.trigger === "deadline") {
              deadlineFiber = yield* Effect.forkIn(
                rig.emitRestartDeadline({
                  event: "restart_required",
                  leaseId: "lease-1",
                  leaseEpoch: 1,
                  reason: spec.label,
                  deadlineAtMs: 0,
                }),
                sessionScope,
              );
            } else {
              yield* rig.emitRestartRequired({
                event: "restart_required",
                leaseId: "lease-1",
                leaseEpoch: 1,
                reason: spec.label,
                deadlineAtMs: undefined,
              });
            }

            yield* TestClock.adjust(Duration.millis(50));
            assert.isFalse(interruptedEarly);
            assert.isFalse(rig.timeline.includes("closeInner:lease-1"));
            assert.strictEqual(factory.handles[0]!.interruptedTurns.length, 0);
            assert.strictEqual(factory.handles.length, 1);

            yield* Deferred.succeed(allowFinish, undefined);
            yield* Fiber.join(startFiber);
            if (deadlineFiber !== undefined) {
              assert.isTrue(yield* Fiber.join(deadlineFiber));
            }
            assert.isFalse(closedEarly);

            yield* collectUntilMatch(observed, (list) =>
              list.some((e) => e.type === "turn.terminal" && e.status === "completed"),
            );
            assert.isFalse(interruptedEarly);
            assert.strictEqual(factory.handles.length, 2);
            assert.strictEqual(factory.handles[0]!.interruptedTurns.length, 1);
            assert.strictEqual(factory.handles[1]!.resumedTurns.length, 1);
            yield* Scope.close(sessionScope, Exit.void);
          });

        yield* runInFlightCase({
          label: "dl-after-running",
          mode: "startTurn",
          runningBeforeSuspend: true,
          trigger: "deadline",
        });
        yield* runInFlightCase({
          label: "dl-before-running",
          mode: "startTurn",
          runningBeforeSuspend: false,
          trigger: "deadline",
        });
        yield* runInFlightCase({
          label: "graceful-after-running",
          mode: "startTurn",
          runningBeforeSuspend: true,
          trigger: "graceful",
        });
        yield* runInFlightCase({
          label: "resume-dl-after-running",
          mode: "resumeTurn",
          runningBeforeSuspend: true,
          trigger: "deadline",
        });

        // Bounded fallback when in-flight startTurn hangs past interruptTimeoutMs or fails/stops.
        for (const mode of ["timeout", "interrupted"] as const) {
          const rig = makeFakeCoordinatorRig();
          const attemptId = RunAttemptId.make(`attempt-fallback-${mode}`);
          const suspended = yield* Deferred.make<void>();
          const neverFinish = yield* Deferred.make<void>();
          const factory = makeFakeInnerFactory({
            driver,
            instanceId,
            providerSessionId,
            supportsResumeTurn: true,
            timeline: rig.timeline,
            onCreated: (handle) => {
              handle.onStartTurn = () =>
                Deferred.succeed(suspended, undefined).pipe(
                  Effect.andThen(Deferred.await(neverFinish)),
                );
            },
          });
          const sessionScope = yield* Scope.make();
          const proxy = yield* openSessionWithLaunchHookRollover({
            launchHook: rig.coordinator,
            sessionScope,
            providerSessionId,
            threadId,
            driver,
            modelSelection: { instanceId, model: "test-model" },
            cwd: "/tmp/workspace",
            openInnerSession: factory.openInnerSession,
            safepointPollMs: 15,
            interruptTimeoutMs: 500,
          });
          const startFiber = yield* Effect.forkIn(
            proxy.startTurn(
              makeTurnInput({
                driver,
                instanceId,
                threadId,
                providerThread: pThread,
                attemptId,
              }),
            ),
            sessionScope,
          );
          yield* Deferred.await(suspended);
          const deadlineFiber = yield* Effect.forkIn(
            rig.emitRestartDeadline({
              event: "restart_required",
              leaseId: "lease-1",
              leaseEpoch: 1,
              reason: `fallback_${mode}`,
              deadlineAtMs: 0,
            }),
            sessionScope,
          );
          yield* TestClock.adjust(Duration.millis(50));
          if (mode === "timeout") {
            yield* TestClock.adjust(Duration.millis(450));
          } else {
            yield* Fiber.interrupt(startFiber);
          }
          assert.isFalse(yield* Fiber.join(deadlineFiber));
          assert.strictEqual(factory.handles.length, 1);
          yield* Scope.close(sessionScope, Exit.void);
        }
      }),
  );

  it.effect(
    "scopes swapping suppression to fromGeneration and defers Step-4 usage_limit rollovers",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const instanceId = ProviderInstanceId.make("codex-default");
        const threadId = ThreadId.make("thread-step4-swapping-scope");
        const providerSessionId = ProviderSessionId.make("psess-step4-swapping-scope");
        const providerThreadId = ProviderThreadId.make("pth-step4-swapping-scope");
        const pThread = makeProviderThread({
          driver,
          instanceId,
          threadId,
          providerSessionId,
          providerThreadId,
          nativeId: "native-step4-scope",
        });

        // 1. Replacement stream closing during Step 4 (even if startTurn hangs) forwards stopped and ends proxyEvents.
        {
          const rig = makeFakeCoordinatorRig();
          const attemptId = RunAttemptId.make("attempt-step4-eof");
          const turn1Id = ProviderTurnId.make("pturn-step4-eof-1");
          const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId });
          const gen2ForwarderExited = yield* Deferred.make<void>();
          const factory = makeFakeInnerFactory({
            driver,
            instanceId,
            providerSessionId,
            supportsResumeTurn: false,
            timeline: rig.timeline,
            onCreated: (handle) => {
              if (handle.gen === 1) {
                handle.onStartTurn = () =>
                  Effect.sync(() => {
                    emit.turn(handle, turn1Id, "running");
                    emit.terminal(handle, turn1Id, "failed", {
                      failure: makeProviderFailure({
                        class: "usage_limit",
                        message: "rate limited",
                        retryable: true,
                      }),
                    });
                  });
              } else if (handle.gen === 2) {
                handle.onStartTurn = () =>
                  Effect.gen(function* () {
                    Queue.offerUnsafe(handle.events, {
                      type: "provider_session.updated",
                      driver,
                      providerSession: {
                        ...makeProviderSession(driver, instanceId, providerSessionId),
                        status: "stopped",
                      },
                    });
                    yield* Queue.end(handle.events).pipe(Effect.ignore);
                    // Wait until Gen 2's forwarder processes stopped + EOF, then hang to prove Step 4 aborts cleanly.
                    yield* Deferred.await(gen2ForwarderExited);
                    return yield* Effect.never;
                  });
              }
            },
          });

          const wrappedOpenInner: typeof factory.openInnerSession = (args) =>
            factory.openInnerSession(args).pipe(
              Effect.map((runtime) =>
                factory.handles.length === 2
                  ? {
                      ...runtime,
                      events: runtime.events.pipe(
                        Stream.ensuring(Deferred.succeed(gen2ForwarderExited, undefined)),
                      ),
                    }
                  : runtime,
              ),
            );

          const sessionScope = yield* Scope.make();
          const proxy = yield* openSessionWithLaunchHookRollover({
            launchHook: rig.coordinator,
            sessionScope,
            providerSessionId,
            threadId,
            driver,
            modelSelection: { instanceId, model: "test-model" },
            cwd: "/tmp/workspace",
            openInnerSession: wrappedOpenInner,
          });
          const streamFiber = yield* Stream.runCollect(proxy.events).pipe(
            Effect.forkIn(sessionScope),
          );

          yield* proxy.startTurn(
            makeTurnInput({
              driver,
              instanceId,
              threadId,
              providerThread: pThread,
              attemptId,
            }),
          );

          const collected = yield* Fiber.join(streamFiber);
          assert.isTrue(
            collected.some(
              (event) =>
                event.type === "provider_session.updated" &&
                event.providerSession.status === "stopped",
            ),
          );
          yield* Scope.close(sessionScope, Exit.void);
        }

        // 2. Replacement hitting usage_limit during Step 4 chains rollover #2 whether startTurn succeeds, fails, or hangs.
        for (const startTurnOutcome of ["succeed", "fail", "hang"] as const) {
          const rig = makeFakeCoordinatorRig();
          const attemptId = RunAttemptId.make(`attempt-step4-limit-${startTurnOutcome}`);
          const turn1Id = ProviderTurnId.make(`pturn-step4-limit-${startTurnOutcome}-1`);
          const turn2Id = ProviderTurnId.make(`pturn-step4-limit-${startTurnOutcome}-2`);
          const turn3Id = ProviderTurnId.make(`pturn-step4-limit-${startTurnOutcome}-3`);
          const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId });
          const gen2ForwarderExited = yield* Deferred.make<void>();
          const factory = makeFakeInnerFactory({
            driver,
            instanceId,
            providerSessionId,
            supportsResumeTurn: false,
            timeline: rig.timeline,
            onCreated: (handle) => {
              if (handle.gen === 1) {
                handle.onStartTurn = () =>
                  Effect.sync(() => {
                    emit.turn(handle, turn1Id, "running");
                    emit.terminal(handle, turn1Id, "failed", {
                      failure: makeProviderFailure({
                        class: "usage_limit",
                        message: "gen1 rate limited",
                        retryable: true,
                      }),
                    });
                  });
              } else if (handle.gen === 2) {
                handle.onStartTurn = () =>
                  Effect.gen(function* () {
                    emit.turn(handle, turn2Id, "running");
                    emit.turn(handle, turn2Id, "failed");
                    emit.terminal(handle, turn2Id, "failed", {
                      failure: makeProviderFailure({
                        class: "usage_limit",
                        message: "gen2 immediate 429 during step 4",
                        retryable: true,
                      }),
                    });
                    yield* Queue.end(handle.events).pipe(Effect.ignore);
                    // Ensure Gen 2's terminal + EOF are consumed while rollover #1 is still swapping.
                    yield* Deferred.await(gen2ForwarderExited);
                    if (startTurnOutcome === "fail") {
                      return yield* Effect.die("startTurn failed after usage_limit");
                    }
                    if (startTurnOutcome === "hang") {
                      return yield* Effect.never;
                    }
                  });
              } else if (handle.gen === 3) {
                handle.onStartTurn = () =>
                  Effect.sync(() => {
                    emit.turn(handle, turn3Id, "running");
                    emit.terminal(handle, turn3Id, "completed");
                  });
              }
            },
          });

          const wrappedOpenInner: typeof factory.openInnerSession = (args) =>
            factory.openInnerSession(args).pipe(
              Effect.map((runtime) =>
                factory.handles.length === 2
                  ? {
                      ...runtime,
                      events: runtime.events.pipe(
                        Stream.ensuring(Deferred.succeed(gen2ForwarderExited, undefined)),
                      ),
                    }
                  : runtime,
              ),
            );

          const sessionScope = yield* Scope.make();
          const { proxy, observed } = yield* openProxyRig({
            launchHook: rig.coordinator,
            sessionScope,
            providerSessionId,
            threadId,
            driver,
            instanceId,
            openInnerSession: wrappedOpenInner,
          });
          yield* proxy.startTurn(
            makeTurnInput({
              driver,
              instanceId,
              threadId,
              providerThread: pThread,
              attemptId,
            }),
          );
          const events = yield* collectUntilMatch(observed, (list) =>
            list.some((e) => e.type === "turn.terminal"),
          );
          const terminals = events.filter((e) => e.type === "turn.terminal");
          assert.strictEqual(terminals.length, 1);
          assert.strictEqual(terminals[0]!.status, "completed");
          assert.strictEqual(factory.handles.length, 3);
          yield* Scope.close(sessionScope, Exit.void);
        }
      }),
  );

  it.effect("aborts early usage_limit rotation when the original startTurn call fails", () =>
    Effect.gen(function* () {
      const driver = ProviderDriverKind.make("codex");
      const instanceId = ProviderInstanceId.make("codex-default");
      const threadId = ThreadId.make("thread-start-fail-race");
      const providerSessionId = ProviderSessionId.make("psess-start-fail-race");
      const providerThreadId = ProviderThreadId.make("pth-start-fail-race");
      const attemptId = RunAttemptId.make("attempt-start-fail-race");
      const turn1Id = ProviderTurnId.make("pturn-start-fail-1");
      const turn2Id = ProviderTurnId.make("pturn-start-fail-2");
      const pThread = makeProviderThread({
        driver,
        instanceId,
        threadId,
        providerSessionId,
        providerThreadId,
        nativeId: "native-start-fail-race",
      });
      const rig = makeFakeCoordinatorRig();
      const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId });
      const step3Entered = yield* Deferred.make<void>();
      const allowOpenFinish = yield* Deferred.make<void>();
      let replacementStartTurnCalls = 0;

      const factory = makeFakeInnerFactory({
        driver,
        instanceId,
        providerSessionId,
        supportsResumeTurn: false,
        timeline: rig.timeline,
        onCreated: (handle) => {
          if (handle.gen === 1) {
            handle.onStartTurn = () =>
              Effect.gen(function* () {
                emit.terminal(handle, turn1Id, "failed", {
                  failure: makeProviderFailure({
                    class: "usage_limit",
                    message: "rate limited",
                    retryable: true,
                  }),
                });
                yield* Deferred.await(step3Entered);
                return yield* Effect.die("startTurn rejected after early usage_limit");
              });
          } else {
            handle.onStartTurn = () =>
              Effect.sync(() => {
                replacementStartTurnCalls += 1;
                emit.terminal(handle, turn2Id, "completed");
              });
          }
        },
      });

      let openCalls = 0;
      const wrappedOpenInner: typeof factory.openInnerSession = (args) =>
        Effect.gen(function* () {
          openCalls += 1;
          if (openCalls === 2) {
            yield* Deferred.succeed(step3Entered, undefined);
            yield* Deferred.await(allowOpenFinish);
          }
          return yield* factory.openInnerSession(args);
        });

      const sessionScope = yield* Scope.make();
      const { proxy, observed } = yield* openProxyRig({
        launchHook: rig.coordinator,
        sessionScope,
        providerSessionId,
        threadId,
        driver,
        instanceId,
        openInnerSession: wrappedOpenInner,
      });

      const startExit = yield* Effect.exit(
        proxy.startTurn(
          makeTurnInput({
            driver,
            instanceId,
            threadId,
            providerThread: pThread,
            attemptId,
          }),
        ),
      );
      assert.isTrue(Exit.isFailure(startExit));
      yield* Deferred.succeed(allowOpenFinish, undefined);
      const events = yield* collectUntilMatch(observed, (es) =>
        es.some((e) => e.type === "turn.terminal"),
      );
      const terminal = events.find((e) => e.type === "turn.terminal");
      assert.strictEqual(terminal?.status, "interrupted");
      assert.strictEqual(replacementStartTurnCalls, 0);
      yield* Scope.close(sessionScope, Exit.void);
    }),
  );

  it.effect(
    "emits only one terminal when startTurn fails during Step 4 and the replacement emits a terminal",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const instanceId = ProviderInstanceId.make("codex-default");
        const threadId = ThreadId.make("thread-step4-start-fail-race");
        const providerSessionId = ProviderSessionId.make("psess-step4-start-fail-race");
        const providerThreadId = ProviderThreadId.make("pth-step4-start-fail-race");
        const attemptId = RunAttemptId.make("attempt-step4-start-fail-race");
        const turn1Id = ProviderTurnId.make("pturn-step4-start-fail-1");
        const turn2Id = ProviderTurnId.make("pturn-step4-start-fail-2");
        const pThread = makeProviderThread({
          driver,
          instanceId,
          threadId,
          providerSessionId,
          providerThreadId,
          nativeId: "native-step4-start-fail-race",
        });
        const rig = makeFakeCoordinatorRig();
        const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId });
        const step4Entered = yield* Deferred.make<void>();
        const releaseReplacementStart = yield* Deferred.make<void>();
        const replacementTerminalObserved = yield* Deferred.make<void>();

        const factory = makeFakeInnerFactory({
          driver,
          instanceId,
          providerSessionId,
          supportsResumeTurn: false,
          timeline: rig.timeline,
          onCreated: (handle) => {
            if (handle.gen === 1) {
              handle.onStartTurn = () =>
                Effect.gen(function* () {
                  emit.terminal(handle, turn1Id, "failed", {
                    failure: makeProviderFailure({
                      class: "usage_limit",
                      message: "rate limited",
                      retryable: true,
                    }),
                  });
                  yield* Deferred.await(step4Entered);
                  return yield* Effect.die("startTurn rejected after Step 4 started");
                });
            } else {
              handle.onStartTurn = () =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(step4Entered, undefined);
                  yield* Deferred.await(releaseReplacementStart);
                }).pipe(
                  Effect.onInterrupt(() =>
                    Effect.gen(function* () {
                      emit.terminal(handle, turn2Id, "completed");
                      yield* Deferred.await(replacementTerminalObserved);
                    }),
                  ),
                );
            }
          },
        });

        const sessionScope = yield* Scope.make();
        const { proxy, observed } = yield* openProxyRig({
          launchHook: rig.coordinator,
          sessionScope,
          providerSessionId,
          threadId,
          driver,
          instanceId,
          openInnerSession: factory.openInnerSession,
        });
        const firstTerminalFiber = yield* collectUntilMatch(observed, (es) =>
          es.some((e) => e.type === "turn.terminal" && e.status === "completed"),
        ).pipe(
          Effect.tap(() => Deferred.succeed(replacementTerminalObserved, undefined)),
          Effect.forkChild,
        );

        const startExit = yield* Effect.exit(
          proxy.startTurn(
            makeTurnInput({
              driver,
              instanceId,
              threadId,
              providerThread: pThread,
              attemptId,
            }),
          ),
        );
        assert.isTrue(Exit.isFailure(startExit));
        const firstBatch = yield* Fiber.join(firstTerminalFiber);
        const restBatch = yield* collectUntilMatch(observed, (es) =>
          es.some(
            (e) => e.type === "provider_session.updated" && e.providerSession.status === "stopped",
          ),
        );
        const terminals = [...firstBatch, ...restBatch].filter((e) => e.type === "turn.terminal");
        assert.strictEqual(terminals.length, 1);
        assert.strictEqual(terminals[0]!.status, "completed");
        yield* Scope.close(sessionScope, Exit.void);
      }),
  );

  it.effect(
    "keeps the live replacement session when startTurn fails after a Step 4 replacement terminal already completed the turn",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const instanceId = ProviderInstanceId.make("codex-default");
        const threadId = ThreadId.make("thread-step4-already-done-start-fail");
        const providerSessionId = ProviderSessionId.make("psess-step4-already-done");
        const providerThreadId = ProviderThreadId.make("pth-step4-already-done");
        const attemptId = RunAttemptId.make("attempt-step4-already-done");
        const turn1Id = ProviderTurnId.make("pturn-step4-done-1");
        const turn2Id = ProviderTurnId.make("pturn-step4-done-2");
        const turn3Id = ProviderTurnId.make("pturn-step4-done-3");
        const pThread = makeProviderThread({
          driver,
          instanceId,
          threadId,
          providerSessionId,
          providerThreadId,
          nativeId: "native-step4-already-done",
        });
        const rig = makeFakeCoordinatorRig();
        const emit = makeProxyEvents({ driver, threadId, providerThreadId, attemptId });
        const allowOriginalStartFail = yield* Deferred.make<void>();
        const releaseReplacementStart = yield* Deferred.make<void>();
        let replacementCalls = 0;

        const factory = makeFakeInnerFactory({
          driver,
          instanceId,
          providerSessionId,
          supportsResumeTurn: false,
          timeline: rig.timeline,
          onCreated: (handle) => {
            if (handle.gen === 1) {
              handle.onStartTurn = () =>
                Effect.gen(function* () {
                  emit.terminal(handle, turn1Id, "failed", {
                    failure: makeProviderFailure({
                      class: "usage_limit",
                      message: "rate limited",
                      retryable: true,
                    }),
                  });
                  yield* Deferred.await(allowOriginalStartFail);
                  return yield* Effect.die("stale gen 1 startTurn failed after gen 2 completed");
                });
            } else {
              handle.onStartTurn = () =>
                Effect.gen(function* () {
                  replacementCalls += 1;
                  if (replacementCalls === 1) {
                    emit.terminal(handle, turn2Id, "completed");
                    yield* Deferred.await(releaseReplacementStart);
                    return;
                  }
                  emit.terminal(handle, turn3Id, "completed");
                });
            }
          },
        });

        const sessionScope = yield* Scope.make();
        const { proxy, observed } = yield* openProxyRig({
          launchHook: rig.coordinator,
          sessionScope,
          providerSessionId,
          threadId,
          driver,
          instanceId,
          openInnerSession: factory.openInnerSession,
        });

        const startFiber = yield* Effect.forkChild(
          Effect.exit(
            proxy.startTurn(
              makeTurnInput({
                driver,
                instanceId,
                threadId,
                providerThread: pThread,
                attemptId,
              }),
            ),
          ),
        );
        const firstEvents = yield* collectUntilMatch(observed, (es) =>
          es.some((e) => e.type === "turn.terminal" && e.providerTurnId === turn2Id),
        );
        yield* Deferred.succeed(allowOriginalStartFail, undefined);
        const startExit = yield* Fiber.join(startFiber);
        assert.isTrue(Exit.isFailure(startExit));
        yield* Deferred.succeed(releaseReplacementStart, undefined);

        yield* proxy.startTurn(
          makeTurnInput({
            driver,
            instanceId,
            threadId,
            providerThread: pThread,
            attemptId: RunAttemptId.make("attempt-step4-already-done-next"),
          }),
        );
        const followUpEvents = yield* collectUntilMatch(observed, (es) =>
          es.some((e) => e.type === "turn.terminal" && e.providerTurnId === turn3Id),
        );
        const allEvents = [...firstEvents, ...followUpEvents];
        const firstTurnTerminals = allEvents
          .filter((e) => e.type === "turn.terminal")
          .filter((e) => e.providerTurnId !== turn3Id);
        assert.strictEqual(firstTurnTerminals.length, 1);
        assert.strictEqual(firstTurnTerminals[0]!.status, "completed");
        assert.isFalse(
          allEvents.some(
            (e) => e.type === "provider_session.updated" && e.providerSession.status === "stopped",
          ),
        );
        assert.strictEqual(factory.handles.length, 2);
        yield* Scope.close(sessionScope, Exit.void);
      }),
  );
});
