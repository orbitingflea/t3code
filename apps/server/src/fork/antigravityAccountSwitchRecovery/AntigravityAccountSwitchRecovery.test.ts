import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts/settings";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2ThreadHandoff,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/adapter";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../../config.ts";
import * as McpSessionRegistryTestkit from "../../mcp/McpSessionRegistry.testkit.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderTurnStartServiceTestkit from "../../../testkit/ProviderTurnStartFixtures.ts";
import * as RuntimeLayer from "../../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import {
  ANTIGRAVITY_CLI_TOKEN_FILE,
  writeAntigravitySessionState,
} from "../antigravityCliRuntime/antigravityCliRuntime.ts";
import {
  ACCOUNT_SWITCH_RETRY_PREFIX,
  accountSwitchCandidateThreadsQuery,
  antigravityAccountSwitchRecoveryDecision,
  buildAccountSwitchRetryCommand,
  loadRecoveryProjection,
  MAX_ACCOUNT_SWITCH_AGE_MS,
  MAX_ACCOUNT_SWITCH_RETRIES,
} from "./AntigravityAccountSwitchRecovery.ts";
import * as AntigravityAccountSwitchRecoveryWorker from "./AntigravityAccountSwitchRecoveryWorker.ts";

const startMs = Date.parse("2026-12-06T00:00:00.000Z");
const at = (seconds: number) => DateTime.makeUnsafe(startMs + seconds * 1_000);
const agyInstance = ProviderInstanceId.make("antigravity");
const agyDriver = ProviderDriverKind.make("antigravity");
const threadId = ThreadId.make("thread:agy-switch");
const providerSessionId = ProviderSessionId.make("session:agy-switch");
const providerThreadId = ProviderThreadId.make("pt:agy-switch");
const nativeSessionId = "11111111-1111-4111-8111-111111111111";
const runId = (ordinal: number) => RunId.make(`run:${threadId}:${ordinal}`);
const nodeId = (ordinal: number) => NodeId.make(`node:${threadId}:${ordinal}`);
const retryId = (ordinal: number) =>
  MessageId.make(`${ACCOUNT_SWITCH_RETRY_PREFIX}${threadId}:${runId(ordinal)}`);

const threadCreated = (
  instance = "antigravity",
): Extract<OrchestrationV2DomainEvent, { readonly type: "thread.created" }> => {
  const instanceId = ProviderInstanceId.make(instance);
  return {
    id: EventId.make("event:thread"),
    type: "thread.created",
    threadId,
    occurredAt: at(0),
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project:agy-switch"),
      title: "agy-switch",
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "gemini-4-neon" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThreadId,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: at(0),
      updatedAt: at(0),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  };
};

const run = (
  ordinal: number,
  status: OrchestrationV2Run["status"],
  second: number,
  userMessageId: string = `message:${ordinal}`,
): OrchestrationV2Run => ({
  id: runId(ordinal),
  threadId,
  ordinal,
  providerInstanceId: agyInstance,
  modelSelection: { instanceId: agyInstance, model: "gemini-4-neon" },
  providerThreadId,
  userMessageId: MessageId.make(userMessageId),
  rootNodeId: nodeId(ordinal),
  activeAttemptId: null,
  status,
  requestedAt: at(second),
  startedAt: at(second),
  completedAt: ["completed", "failed", "interrupted", "cancelled"].includes(status)
    ? at(second)
    : null,
  checkpointId: null,
  contextHandoffId: null,
});

const providerThread = (
  overrides: Partial<OrchestrationV2ProviderThread> = {},
): OrchestrationV2ProviderThread => ({
  id: providerThreadId,
  driver: agyDriver,
  providerInstanceId: agyInstance,
  providerSessionId,
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef: {
    driver: agyDriver,
    nativeId: TrimmedNonEmptyString.make(nativeSessionId),
    strength: "strong",
  },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: 1,
  lastRunOrdinal: 1,
  handoffIds: [],
  forkedFrom: null,
  pendingBackgroundTasks: [],
  contextUsage: null,
  nativeMetadata: null,
  goal: null,
  createdAt: at(0),
  updatedAt: at(0),
  ...overrides,
});

const attempt = (
  ordinal: number,
  attemptOrdinal = 1,
  overrides: Partial<OrchestrationV2RunAttempt> = {},
): OrchestrationV2RunAttempt => ({
  id: RunAttemptId.make(`attempt:${ordinal}:${attemptOrdinal}`),
  nativeThreadId: nativeSessionId,
  runId: runId(ordinal),
  attemptOrdinal,
  rootNodeId: nodeId(ordinal),
  providerInstanceId: agyInstance,
  providerThreadId,
  providerTurnId: null,
  reason: "initial",
  status: "failed",
  startedAt: at(0),
  completedAt: at(0),
  ...overrides,
});

const itemBase = (ordinal: number, second: number, suffix: string) => ({
  id: TurnItemId.make(`item:${ordinal}:${suffix}`),
  threadId,
  runId: runId(ordinal),
  nodeId: nodeId(ordinal),
  providerThreadId,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: ordinal * 100 + 1,
  title: null,
  startedAt: at(second),
  completedAt: at(second),
  updatedAt: at(second),
});

const usageLimitError = (
  overrides: Partial<OrchestrationV2ProviderFailure> = {},
): OrchestrationV2ProviderFailure => ({
  class: "usage_limit",
  message: "Quota exhausted.",
  code: null,
  retryable: false,
  ...overrides,
});

const errorItem = (
  ordinal: number,
  second: number,
  failure: OrchestrationV2ProviderFailure = usageLimitError(),
): OrchestrationV2TurnItem => ({
  ...itemBase(ordinal, second, "error"),
  type: "error",
  status: "failed",
  failure,
});

const projectionOf = (input: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly turnItems?: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly providerTurns?: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly thread?: Partial<OrchestrationV2ThreadProjection["thread"]>;
  readonly runtimeRequests?: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly attempts?: ReadonlyArray<OrchestrationV2RunAttempt>;
  readonly providerThreads?: ReadonlyArray<OrchestrationV2ProviderThread>;
}): OrchestrationV2ThreadProjection => {
  const base = ProjectionStore.emptyProjection(threadCreated());
  return {
    ...base,
    thread: { ...base.thread, ...input.thread },
    runs: input.runs,
    turnItems: input.turnItems ?? [],
    providerTurns: input.providerTurns ?? [],
    runtimeRequests: input.runtimeRequests ?? [],
    messages: input.messages ?? [],
    attempts: input.attempts ?? [attempt(1)],
    providerThreads: input.providerThreads ?? [providerThread()],
  };
};

const failed = (overrides: Partial<Parameters<typeof projectionOf>[0]> = {}) =>
  projectionOf({ runs: [run(1, "failed", 0)], turnItems: [errorItem(1, 0)], ...overrides });

const decide = (projection: OrchestrationV2ThreadProjection, second = 0) =>
  antigravityAccountSwitchRecoveryDecision(projection, startMs + second * 1_000);

describe("antigravityAccountSwitchRecoveryDecision", () => {
  it("returns eligible for a root Antigravity usage_limit failure without resetAt and builds the retry command", () => {
    const decision = decide(failed(), 1);
    assert.deepStrictEqual(decision, {
      kind: "eligible",
      runId: runId(1),
      messageId: retryId(1),
      providerSessionId,
      nativeThreadId: nativeSessionId,
    });
    if (decision.kind !== "eligible") return;
    const commandId = CommandId.make(`${decision.messageId}:1`);
    assert.deepStrictEqual(buildAccountSwitchRetryCommand({ threadId, decision, commandId }), {
      type: "message.dispatch",
      commandId,
      messageId: retryId(1),
      threadId,
      text: "Continue where you left off.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  it("also accepts usage_limit failures with resetAt and preserves outputSchema", () => {
    const schema = {
      type: "object",
      properties: { ok: { type: "boolean" } },
      required: ["ok"],
    } as const;
    const decision = decide(
      failed({
        runs: [{ ...run(1, "failed", 0), outputSchema: schema }],
        turnItems: [errorItem(1, 0, usageLimitError({ resetAt: DateTime.formatIso(at(3_600)) }))],
      }),
      5,
    );
    assert.strictEqual(decision.kind, "eligible");
    if (decision.kind !== "eligible") return;
    assert.deepStrictEqual(decision.outputSchema, schema);
    const cmd = buildAccountSwitchRetryCommand({
      threadId,
      decision,
      commandId: CommandId.make(`${decision.messageId}:1`),
    });
    assert.deepStrictEqual(cmd.outputSchema, schema);
    assert.isUndefined(cmd.usageLimitContinuationOfRunId);
  });

  it("caps consecutive account-switch retries at 3 and resets after a non-retry run", () => {
    const afterTwo = projectionOf({
      runs: [
        run(1, "failed", 0),
        run(2, "failed", 10, retryId(1)),
        run(3, "failed", 20, retryId(2)),
      ],
      turnItems: [errorItem(1, 0), errorItem(2, 10), errorItem(3, 20)],
      attempts: [attempt(3)],
    });
    assert.strictEqual(decide(afterTwo, 25).kind, "eligible");

    const afterThree = projectionOf({
      runs: [...afterTwo.runs, run(4, "failed", 30, retryId(3))],
      turnItems: [...afterTwo.turnItems, errorItem(4, 30)],
      attempts: [attempt(4)],
    });
    assert.deepStrictEqual(decide(afterThree, 35), { kind: "skip" });
    assert.strictEqual(MAX_ACCOUNT_SWITCH_RETRIES, 3);

    const afterUserReset = projectionOf({
      runs: [...afterThree.runs, run(5, "failed", 40, "user-msg-5")],
      turnItems: [...afterThree.turnItems, errorItem(5, 40)],
      attempts: [attempt(5)],
    });
    assert.strictEqual(decide(afterUserReset, 45).kind, "eligible");
  });

  it("resolves providerThread from latest attempt, falls back to latest root providerThread, and skips non-antigravity drivers", () => {
    const pt2Id = ProviderThreadId.make("pt:agy-switch:2");
    const sess2Id = ProviderSessionId.make("session:agy-switch:2");
    const subagentPt = providerThread({
      id: ProviderThreadId.make("pt:subagent"),
      ownerNodeId: nodeId(1),
      updatedAt: at(100),
      providerSessionId: ProviderSessionId.make("session:subagent"),
    });
    const newerRootPt = providerThread({
      id: pt2Id,
      providerSessionId: sess2Id,
      updatedAt: at(50),
      nativeThreadRef: {
        driver: agyDriver,
        nativeId: TrimmedNonEmptyString.make("22222222-2222-4222-8222-222222222222"),
        strength: "strong",
      },
    });
    const withAttempts = decide(
      failed({
        attempts: [
          attempt(1, 1, { providerThreadId, nativeThreadId: "old-native" }),
          attempt(1, 2, { providerThreadId: pt2Id, nativeThreadId: "attempt-2-native" }),
        ],
        providerThreads: [providerThread(), newerRootPt, subagentPt],
      }),
    );
    assert.deepStrictEqual(withAttempts, {
      kind: "eligible",
      runId: runId(1),
      messageId: retryId(1),
      providerSessionId: sess2Id,
      nativeThreadId: "attempt-2-native",
    });

    const fallbackToLatestRoot = decide(
      failed({
        runs: [{ ...run(1, "failed", 0), providerThreadId: null }],
        attempts: [],
        providerThreads: [providerThread(), newerRootPt, subagentPt],
      }),
    );
    assert.deepStrictEqual(fallbackToLatestRoot, {
      kind: "eligible",
      runId: runId(1),
      messageId: retryId(1),
      providerSessionId: sess2Id,
      nativeThreadId: "22222222-2222-4222-8222-222222222222",
    });

    const codexDriver = ProviderDriverKind.make("codex");
    assert.deepStrictEqual(
      decide(failed({ providerThreads: [providerThread({ driver: codexDriver })] })),
      { kind: "skip" },
    );
  });

  it("skips deleted, archived, settled, active handoff, delegated, workflow, non-held active/queued, and pending runtime request threads", () => {
    const activeHandoff = { state: "preparing" } as unknown as OrchestrationV2ThreadHandoff;
    const failedHandoff = { state: "failed" } as unknown as OrchestrationV2ThreadHandoff;
    assert.strictEqual(decide(failed({ thread: { deletedAt: at(1) } })).kind, "skip");
    assert.strictEqual(decide(failed({ thread: { archivedAt: at(1) } })).kind, "skip");
    assert.strictEqual(decide(failed({ thread: { settledOverride: "settled" } })).kind, "skip");
    assert.strictEqual(decide(failed({ thread: { handoff: activeHandoff } })).kind, "skip");
    assert.strictEqual(decide(failed({ thread: { handoff: failedHandoff } })).kind, "eligible");
    assert.strictEqual(
      decide(
        failed({
          thread: {
            lineage: {
              parentThreadId: ThreadId.make("parent"),
              relationshipToParent: "subagent",
              rootThreadId: ThreadId.make("parent"),
            },
          },
        }),
      ).kind,
      "skip",
    );
    assert.strictEqual(
      decide(
        failed({
          thread: {
            workflowRun: { workflowRunId: "wf:1", stepKey: "step-1" } as never,
          },
        }),
      ).kind,
      "skip",
    );
    assert.strictEqual(
      decide(failed({ runs: [run(1, "failed", 0), run(2, "queued", 1)] })).kind,
      "skip",
    );
    assert.strictEqual(
      decide(failed({ runs: [run(1, "failed", 0), { ...run(2, "queued", 1), queueHeld: true }] }))
        .kind,
      "eligible",
    );
    assert.strictEqual(
      decide(
        failed({
          runtimeRequests: [
            {
              id: RuntimeRequestId.make("req:1"),
              threadId,
              runId: runId(1),
              nodeId: nodeId(1),
              status: "pending",
            } as unknown as OrchestrationV2RuntimeRequest,
          ],
        }),
      ).kind,
      "skip",
    );
  });

  it("skips user-stopped, provider-switched, idle-compaction, scheduled-fresh, continuation-pre-prompt, non-usage-limit, and >24h old failures", () => {
    const otherInstance = ProviderInstanceId.make("claudeAgent");
    assert.strictEqual(
      decide(failed({ thread: { providerInstanceId: otherInstance } })).kind,
      "skip",
    );
    assert.strictEqual(
      decide(failed({ thread: { modelSelection: { instanceId: otherInstance, model: "x" } } }))
        .kind,
      "skip",
    );
    assert.strictEqual(
      decide(
        failed({
          turnItems: [
            errorItem(1, 0),
            {
              ...itemBase(1, 0, "stop"),
              type: "run_interrupt_request",
              status: "completed",
            } as OrchestrationV2TurnItem,
          ],
        }),
      ).kind,
      "skip",
    );
    assert.strictEqual(
      decide(
        failed({
          turnItems: [
            errorItem(1, 0),
            {
              ...itemBase(1, 0, "stop"),
              type: "run_interrupt_request",
              status: "cancelled",
            } as OrchestrationV2TurnItem,
          ],
        }),
      ).kind,
      "eligible",
    );
    assert.strictEqual(
      decide(
        failed({
          messages: [
            {
              id: MessageId.make("message:1"),
              threadId,
              runId: runId(1),
              role: "user",
              text: "/compact",
              attachments: [],
              createdBy: "agent",
              creationSource: "server",
              idleCompactionOfRunId: runId(0),
              createdAt: at(0),
              updatedAt: at(0),
            } as unknown as OrchestrationV2ConversationMessage,
          ],
        }),
      ).kind,
      "skip",
    );
    assert.strictEqual(
      decide(
        failed({
          runs: [{ ...run(1, "failed", 0), freshContext: true }],
          turnItems: [
            {
              ...itemBase(1, 0, "prompt"),
              ordinal: 100,
              type: "user_message",
              status: "completed",
              messageId: MessageId.make("message:1"),
              inputIntent: "turn_start",
              scheduledTaskId: ScheduledTaskId.make("task:1"),
              createdBy: "agent",
              creationSource: "server",
              freshContext: true,
              text: "Scheduled",
              attachments: [],
            } as unknown as OrchestrationV2TurnItem,
            errorItem(1, 0),
          ],
        }),
      ).kind,
      "skip",
    );
    assert.strictEqual(
      decide(
        failed({
          runs: [{ ...run(1, "failed", 0), restartContinuationOfRunId: runId(0) }],
          providerTurns: [
            {
              id: ProviderTurnId.make("turn:1"),
              threadId,
              runId: runId(1),
              runAttemptId: RunAttemptId.make("attempt:1:1"),
              providerThreadId,
              nodeId: nodeId(1),
              status: "failed",
              startedAt: at(0),
              completedAt: at(0),
              promptDispatched: false,
            } as unknown as OrchestrationV2ProviderTurn,
          ],
        }),
      ).kind,
      "skip",
    );
    assert.strictEqual(
      decide(
        failed({
          turnItems: [
            errorItem(1, 0, {
              class: "provider_error",
              message: "Overloaded.",
              code: null,
              retryable: true,
            }),
          ],
        }),
      ).kind,
      "skip",
    );
    assert.strictEqual(decide(failed(), MAX_ACCOUNT_SWITCH_AGE_MS / 1_000).kind, "eligible");
    assert.strictEqual(decide(failed(), MAX_ACCOUNT_SWITCH_AGE_MS / 1_000 + 1).kind, "skip");
  });

  it("waits until snoozedUntil expires", () => {
    const snoozed = failed({ thread: { snoozedUntil: at(120) } });
    assert.deepStrictEqual(decide(snoozed, 60), { kind: "wait", dueAtMs: startMs + 120_000 });
    assert.strictEqual(decide(snoozed, 120).kind, "eligible");
  });
});

const agyEnabledSettings: ServerSettingsValue = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    ...DEFAULT_SERVER_SETTINGS.providerInstances,
    [agyInstance]: { driver: agyDriver, enabled: true },
  },
};

const writeToken = (tokenPath: string, refreshToken: string, email: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true });
    yield* fs.writeFileString(
      tokenPath,
      JSON.stringify({ refresh_token: refreshToken, id_token_email: email }),
    );
  });

const withWorker = <A>(
  body: (ctx: {
    readonly dispatched: Queue.Queue<{ readonly commandId: string; readonly messageId: string }>;
    readonly sql: SqlClient.SqlClient;
    readonly store: ProjectionStore.ProjectionStoreV2["Service"];
    readonly stateDir: string;
    readonly tokenPath: string;
    readonly liveSessionRef: Ref.Ref<
      Option.Option<Pick<ProviderAdapter.ProviderAdapterSessionRuntime, "accountChanged">>
    >;
    readonly sessionGetCount: Ref.Ref<number>;
    readonly setSettings: (next: ServerSettingsValue) => Effect.Effect<void>;
    readonly fail: (ordinal: number, second: number, userMessageId?: string) => Effect.Effect<void>;
    readonly archive: () => Effect.Effect<void>;
    readonly awaitSweep: Effect.Effect<void>;
    readonly tick: (seconds?: number) => Effect.Effect<void>;
  }) => Effect.Effect<A, never, FileSystem.FileSystem | Path.Path>,
  options?: {
    readonly seedFailure?: boolean;
    readonly snoozedUntilSecond?: number;
    readonly appFolder?: "antigravity-cli" | "antigravity-acp" | "none";
    readonly initialLiveAccountChanged?: Effect.Effect<boolean> | "none" | "undefined-probe";
    readonly initialSettings?: ServerSettingsValue;
    readonly failedDispatches?: number;
  },
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(startMs);
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const settingsChanges = yield* Queue.unbounded<ServerSettingsValue>();
    const dispatched = yield* Queue.unbounded<{
      readonly commandId: string;
      readonly messageId: string;
    }>();
    const settingsRef = yield* Ref.make(options?.initialSettings ?? agyEnabledSettings);
    const sessionGetCount = yield* Ref.make(0);
    const liveSessionRef = yield* Ref.make<
      Option.Option<Pick<ProviderAdapter.ProviderAdapterSessionRuntime, "accountChanged">>
    >(
      options?.initialLiveAccountChanged === undefined ||
        options.initialLiveAccountChanged === "none"
        ? Option.none()
        : options.initialLiveAccountChanged === "undefined-probe"
          ? Option.some({})
          : Option.some({ accountChanged: options.initialLiveAccountChanged }),
    );
    let eventIndex = 0;
    let failuresLeft = options?.failedDispatches ?? 0;

    const layerBase = Layer.mergeAll(
      ProjectionStore.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer)),
      ),
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-fork-agy-switch-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    );

    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      const cliRoot = path.join(stateDir, "cli-root");
      const tokenPath = path.join(cliRoot, "antigravity-cli", ANTIGRAVITY_CLI_TOKEN_FILE);
      const appFolder = options?.appFolder ?? "antigravity-cli";
      if (appFolder !== "none") {
        yield* writeAntigravitySessionState({
          stateDir,
          sessionId: nativeSessionId,
          state: { root: cliRoot, appFolder },
        }).pipe(Effect.orDie);
        if (appFolder === "antigravity-cli") {
          yield* writeToken(tokenPath, "refresh-a", "a@example.com").pipe(Effect.orDie);
        }
      }

      const apply = (event: Omit<OrchestrationV2DomainEvent, "id">) =>
        Effect.gen(function* () {
          const stored = {
            ...event,
            id: EventId.make(`event:${eventIndex++}`),
          } as OrchestrationV2DomainEvent;
          yield* store.apply(stored);
          yield* Queue.offer(events, stored);
        }).pipe(Effect.orDie);

      const fail = (ordinal: number, second: number, userMessageId?: string) =>
        Effect.gen(function* () {
          yield* apply({
            type: "run.updated",
            threadId,
            occurredAt: at(second),
            payload: run(ordinal, "failed", second, userMessageId),
          });
          yield* apply({
            type: "run-attempt.updated",
            threadId,
            occurredAt: at(second),
            payload: attempt(ordinal),
          });
          yield* apply({
            type: "turn-item.updated",
            threadId,
            occurredAt: at(second),
            payload: errorItem(ordinal, second),
          } as Omit<OrchestrationV2DomainEvent, "id">);
        });

      const { id: _id, ...created } = threadCreated();
      const archive = () =>
        apply({
          type: "thread.archived",
          threadId,
          occurredAt: at(10),
          payload: { ...created.payload, archivedAt: at(10) },
        });
      yield* apply(
        options?.snoozedUntilSecond === undefined
          ? created
          : {
              ...created,
              payload: { ...created.payload, snoozedUntil: at(options.snoozedUntilSecond) },
            },
      );
      yield* apply({
        type: "provider-thread.updated",
        threadId,
        occurredAt: at(0),
        payload: providerThread(),
      });
      if (options?.seedFailure !== false) {
        yield* apply({
          type: "run.created",
          threadId,
          occurredAt: at(0),
          payload: run(1, "running", 0),
        });
        yield* fail(1, 0);
      }

      let nextOrdinal = 2;
      const setSettings = (next: ServerSettingsValue) =>
        Ref.set(settingsRef, next).pipe(Effect.andThen(Queue.offer(settingsChanges, next)));

      const sweepDone = yield* Queue.unbounded<void>();
      const observingScheduler = Layer.effect(
        Scheduler.Scheduler,
        Effect.gen(function* () {
          const base = yield* Scheduler.Scheduler;
          return Scheduler.Scheduler.of({
            register: (name, runDueWork) =>
              base.register(
                name,
                runDueWork.pipe(Effect.ensuring(Queue.offer(sweepDone, undefined))),
              ),
          });
        }),
      ).pipe(Layer.provide(Scheduler.layer));
      const awaitSweep = Queue.take(sweepDone).pipe(Effect.asVoid);
      const tick = (seconds = 5) =>
        TestClock.adjust(`${seconds} seconds`).pipe(Effect.andThen(awaitSweep));

      return yield* body({
        dispatched,
        sql,
        store,
        stateDir,
        tokenPath,
        liveSessionRef,
        sessionGetCount,
        setSettings,
        fail,
        archive,
        awaitSweep,
        tick,
      }).pipe(
        Effect.provide(
          AntigravityAccountSwitchRecoveryWorker.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                observingScheduler,
                Layer.mock(ThreadManagement.ThreadManagementService)({
                  dispatch: (command) =>
                    command.type !== "message.dispatch"
                      ? Effect.die("unexpected command")
                      : Effect.gen(function* () {
                          yield* Queue.offer(dispatched, {
                            commandId: command.commandId,
                            messageId: command.messageId,
                          });
                          if (failuresLeft > 0) {
                            failuresLeft--;
                            return yield* Effect.die("dispatch failed");
                          }
                          const second =
                            (DateTime.toEpochMillis(yield* DateTime.now) - startMs) / 1_000;
                          yield* apply({
                            type: "run.created",
                            threadId,
                            occurredAt: at(second),
                            payload: run(nextOrdinal++, "running", second, command.messageId),
                          });
                          return { sequence: 0, storedEvents: [] };
                        }),
                }),
                Layer.mock(Orchestrator.OrchestratorV2)({
                  streamDomainEvents: Stream.fromQueue(events),
                }),
                Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
                  get: () =>
                    Ref.update(sessionGetCount, (n) => n + 1).pipe(
                      Effect.andThen(
                        Ref.get(liveSessionRef) as Effect.Effect<
                          Option.Option<ProviderAdapter.ProviderAdapterSessionRuntime>
                        >,
                      ),
                    ),
                }),
                Layer.mock(ServerSettings.ServerSettingsService)({
                  getSettings: Ref.get(settingsRef),
                  streamChanges: Stream.fromQueue(settingsChanges),
                }),
              ),
            ),
          ),
        ),
      );
    }).pipe(Effect.provide(layerBase));
  });

describe("AntigravityAccountSwitchRecoveryWorker", () => {
  it.effect("uses the 099_BackgroundRecoveryIndexes partial index for candidate sweeps", () =>
    withWorker(({ sql }) =>
      Effect.gen(function* () {
        const plan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN ${accountSwitchCandidateThreadsQuery(sql, startMs)}`;
        const details = plan.map((r) => r.detail).join("; ");
        assert.isTrue(
          plan.some((row) =>
            row.detail.includes("orchestration_v2_projection_turn_items_usage_limit_idx"),
          ),
          `expected usage_limit partial index, got: ${details}`,
        );
        assert.isTrue(
          plan.some((row) =>
            row.detail.includes("orchestration_v2_projection_runs_last_executed_idx"),
          ),
          `expected last_executed_idx, got: ${details}`,
        );
        assert.isTrue(
          plan.some((row) =>
            row.detail.includes("orchestration_v2_projection_turn_items_failed_error_idx"),
          ),
          `expected failed_error_idx, got: ${details}`,
        );
        const matched = yield* accountSwitchCandidateThreadsQuery(sql, startMs);
        assert.deepStrictEqual(
          matched.map((row) => row.thread_id),
          [threadId],
        );
        // Past 24h + clock margin, historical failures are excluded in SQL.
        const expired = yield* accountSwitchCandidateThreadsQuery(
          sql,
          startMs + MAX_ACCOUNT_SWITCH_AGE_MS + 120_000,
        );
        assert.deepStrictEqual(expired, []);
      }).pipe(Effect.orDie),
    ),
  );

  it.effect(
    "loadRecoveryProjection matches full projection decisions across consecutive retries and fallback provider threads",
    () =>
      withWorker(({ fail, sql, store }) =>
        Effect.gen(function* () {
          yield* fail(2, 10, retryId(1));
          yield* fail(3, 20, retryId(2));
          yield* fail(4, 30, retryId(3));

          const full = yield* store.getThreadProjection(threadId);
          const targetedWithSql = yield* loadRecoveryProjection(store, threadId, sql);
          const targetedStoreOnly = yield* loadRecoveryProjection(store, threadId);

          assert.deepStrictEqual(
            antigravityAccountSwitchRecoveryDecision(targetedWithSql, startMs + 35_000),
            antigravityAccountSwitchRecoveryDecision(full, startMs + 35_000),
          );
          assert.deepStrictEqual(
            antigravityAccountSwitchRecoveryDecision(targetedStoreOnly, startMs + 35_000),
            antigravityAccountSwitchRecoveryDecision(full, startMs + 35_000),
          );
          assert.deepStrictEqual(
            antigravityAccountSwitchRecoveryDecision(targetedWithSql, startMs + 35_000),
            { kind: "skip" },
          );
        }).pipe(Effect.orDie),
      ),
  );

  it.effect("dispatches immediately when a live session reports accountChanged", () =>
    Effect.gen(function* () {
      const changedRef = yield* Ref.make(false);
      yield* withWorker(
        ({ dispatched, awaitSweep, tick }) =>
          Effect.gen(function* () {
            yield* awaitSweep;
            assert.strictEqual(yield* Queue.size(dispatched), 0);
            yield* Ref.set(changedRef, true);
            yield* tick(5);
            assert.deepStrictEqual(
              (yield* Queue.clear(dispatched)).map((entry) => entry.messageId),
              [retryId(1)],
            );
          }),
        { initialLiveAccountChanged: Ref.get(changedRef) },
      );
    }),
  );

  it.effect(
    "preserves disk baseline while live so a subsequent idle reap still detects the account switch",
    () =>
      withWorker(
        ({ dispatched, tokenPath, liveSessionRef, awaitSweep, tick }) =>
          Effect.gen(function* () {
            // Startup sweep: live session says unchanged -> worker records Account A baseline on disk.
            yield* awaitSweep;
            assert.strictEqual(yield* Queue.size(dispatched), 0);
            // Session is reaped and account switches to Account B on disk.
            yield* Ref.set(liveSessionRef, Option.none());
            yield* writeToken(tokenPath, "refresh-b", "b@example.com").pipe(Effect.orDie);
            yield* tick(5);
            assert.deepStrictEqual(
              (yield* Queue.clear(dispatched)).map((entry) => entry.messageId),
              [retryId(1)],
            );
          }),
        { initialLiveAccountChanged: Effect.succeed(false) },
      ),
  );

  it.effect(
    "handles offline/reaped CLI sessions: ignores same-email refresh and dispatches on new account",
    () =>
      withWorker(({ dispatched, tokenPath, awaitSweep, tick }) =>
        Effect.gen(function* () {
          yield* awaitSweep;
          assert.strictEqual(yield* Queue.size(dispatched), 0, "records baseline on first sweep");
          // Token refresh for the same email must not trigger a retry.
          yield* writeToken(tokenPath, "refresh-a-rotated", "a@example.com").pipe(Effect.orDie);
          yield* tick(5);
          assert.strictEqual(yield* Queue.size(dispatched), 0, "same email refresh is ignored");
          // Switching to a different account dispatches immediately on next 5s tick.
          yield* writeToken(tokenPath, "refresh-b", "b@example.com").pipe(Effect.orDie);
          yield* tick(5);
          assert.deepStrictEqual(
            (yield* Queue.clear(dispatched)).map((entry) => entry.messageId),
            [retryId(1)],
          );
        }),
      ),
  );

  it.effect("ignores managed antigravity-acp threads and stops polling them", () =>
    withWorker(
      ({ dispatched, sessionGetCount, awaitSweep, tick }) =>
        Effect.gen(function* () {
          yield* awaitSweep;
          const afterFirst = yield* Ref.get(sessionGetCount);
          yield* tick(5);
          yield* tick(5);
          assert.strictEqual(yield* Queue.size(dispatched), 0);
          assert.strictEqual(
            yield* Ref.get(sessionGetCount),
            afterFirst,
            "managed thread records Infinity and stops polling",
          );
        }),
      { appFolder: "antigravity-acp", initialLiveAccountChanged: Effect.succeed(false) },
    ),
  );

  it.effect("respects snooze and dispatches once snooze expires", () =>
    withWorker(
      ({ dispatched, awaitSweep, tick }) =>
        Effect.gen(function* () {
          yield* awaitSweep;
          yield* TestClock.adjust("25 seconds");
          assert.strictEqual(yield* Queue.size(dispatched), 0);
          yield* tick(5);
          assert.deepStrictEqual(
            (yield* Queue.clear(dispatched)).map((entry) => entry.messageId),
            [retryId(1)],
          );
        }),
      { snoozedUntilSecond: 30, initialLiveAccountChanged: Effect.succeed(true) },
    ),
  );

  it.effect("does zero idle session probes when no thread is usage-limited or after archive", () =>
    withWorker(
      ({ sessionGetCount, archive, awaitSweep, tick }) =>
        Effect.gen(function* () {
          yield* awaitSweep;
          const beforeArchive = yield* Ref.get(sessionGetCount);
          assert.isAbove(beforeArchive, 0);
          yield* archive();
          yield* tick(5);
          yield* tick(5);
          assert.strictEqual(
            yield* Ref.get(sessionGetCount),
            beforeArchive,
            "archived thread triggers zero further probes",
          );
        }),
      { initialLiveAccountChanged: Effect.succeed(false) },
    ),
  );

  it.effect("skips while provider is disabled in project settings and wakes when re-enabled", () =>
    withWorker(
      ({ dispatched, setSettings, awaitSweep, tick }) =>
        Effect.gen(function* () {
          yield* awaitSweep;
          yield* tick(5);
          assert.strictEqual(yield* Queue.size(dispatched), 0);
          yield* setSettings(agyEnabledSettings);
          yield* tick(5);
          assert.deepStrictEqual(
            (yield* Queue.clear(dispatched)).map((entry) => entry.messageId),
            [retryId(1)],
          );
        }),
      {
        initialLiveAccountChanged: Effect.succeed(true),
        initialSettings: {
          ...agyEnabledSettings,
          projectSettingsOverrides: {
            [ProjectId.make("project:agy-switch")]: {
              providerInstances: { [agyInstance]: { enabled: false } },
            },
          },
        },
      },
    ),
  );

  it.effect(
    "retries with a fresh commandId after a transient dispatch failure and caps at 3 retries",
    () =>
      withWorker(
        ({ dispatched, fail, awaitSweep, tick }) =>
          Effect.gen(function* () {
            // Startup sweep attempts dispatch #1 and fails transiently.
            yield* awaitSweep;
            const first = yield* Queue.clear(dispatched);
            assert.strictEqual(first.length, 1);
            // Next 5s tick retries with a fresh commandId and succeeds.
            yield* tick(5);
            const second = yield* Queue.clear(dispatched);
            assert.strictEqual(second.length, 1);
            assert.strictEqual(second[0]!.messageId, first[0]!.messageId);
            assert.notStrictEqual(second[0]!.commandId, first[0]!.commandId);

            yield* fail(2, 10, retryId(1));
            yield* tick(5);
            assert.deepStrictEqual(
              (yield* Queue.clear(dispatched)).map((e) => e.messageId),
              [retryId(2)],
            );
            yield* fail(3, 15, retryId(2));
            yield* tick(5);
            assert.deepStrictEqual(
              (yield* Queue.clear(dispatched)).map((e) => e.messageId),
              [retryId(3)],
            );
            yield* fail(4, 20, retryId(3));
            yield* tick(5);
            assert.strictEqual(yield* Queue.size(dispatched), 0, "stops after 3 retries");
          }),
        { initialLiveAccountChanged: Effect.succeed(true), failedDispatches: 1 },
      ),
  );
});

const layerPlatformTest = Layer.merge(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer),
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused"),
  }),
);
const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-fork-agy-switch-orch-",
});
const agyProviderInstance: ProviderInstance = {
  instanceId: agyInstance,
  driverKind: agyDriver,
  continuationIdentity: { driverKind: agyDriver, continuationKey: "antigravity:test" },
  displayName: "antigravity",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter: {
    instanceId: agyInstance,
    driver: agyDriver,
    getCapabilities: () => Effect.succeed(AcpProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => Effect.die("unused"),
  } as ProviderAdapter.ProviderAdapter["Service"],
  textGeneration: {} as ProviderInstance["textGeneration"],
};

const layerOrchestratorTest = Layer.mergeAll(
  RuntimeLayer.layer,
  RuntimeLayer.layerEventSink,
  ThreadCommandExecutor.layer,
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
  Layer.provideMerge(ServerSettings.layerTest(agyEnabledSettings)),
  Layer.provide(ModelManifest.layerTest),
  Layer.provide(
    Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
      getInstance: (instanceId) =>
        Effect.succeed(instanceId === agyInstance ? agyProviderInstance : undefined),
      listInstances: Effect.succeed([agyProviderInstance]),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.never,
    }),
  ),
  Layer.provide(layerPlatformTest),
);

it.layer(layerOrchestratorTest)("account-switch retry under-lock guard in Orchestrator", (it) => {
  const projectId = ProjectId.make("project:agy-switch-gate");

  const ensureProject = Effect.gen(function* () {
    const projects = yield* ProjectService.ProjectService;
    yield* projects.create({
      commandId: CommandId.make("create-project:agy-switch-gate"),
      projectId,
      title: "Agy switch gate",
      workspaceRoot: "/workspace/agy-switch-gate",
    });
  });

  const failedThread = (
    name: string,
    outputSchema?: {
      readonly type: "object";
      readonly properties: { readonly ok: { readonly type: "boolean" } };
      readonly required: ReadonlyArray<"ok">;
    },
  ) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const id = ThreadId.make(`thread:agy-switch-gate:${name}`);
      const ptId = ProviderThreadId.make(`pt:${id}`);
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`create-thread:${id}`),
        threadId: id,
        projectId,
        title: name,
        modelSelection: { instanceId: agyInstance, model: "gemini-4-neon" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`send:${id}`),
        threadId: id,
        messageId: MessageId.make(`message:${id}`),
        text: "Do the work",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        ...(outputSchema === undefined ? {} : { outputSchema }),
      });
      const started = (yield* orchestrator.getThreadProjection(id)).runs.at(-1)!;
      const existingAttempt = (yield* orchestrator.getThreadProjection(id)).attempts.find(
        (candidate) => candidate.runId === started.id,
      );
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make(`event:${id}:pt`),
            type: "provider-thread.updated",
            threadId: id,
            providerInstanceId: agyInstance,
            occurredAt: now,
            payload: providerThread({
              id: ptId,
              appThreadId: id,
              createdAt: now,
              updatedAt: now,
            }),
          },
          {
            id: EventId.make(`event:${started.id}:attempt`),
            type: "run-attempt.updated",
            threadId: id,
            runId: started.id,
            providerInstanceId: agyInstance,
            occurredAt: now,
            payload: {
              id: existingAttempt?.id ?? RunAttemptId.make(`attempt:${started.id}`),
              nativeThreadId: nativeSessionId,
              runId: started.id,
              attemptOrdinal: existingAttempt?.attemptOrdinal ?? 1,
              rootNodeId: started.rootNodeId!,
              providerInstanceId: agyInstance,
              providerThreadId: ptId,
              providerTurnId: null,
              reason: "initial",
              status: "failed",
              startedAt: now,
              completedAt: now,
            },
          },
          {
            id: EventId.make(`event:${started.id}:failed`),
            type: "run.updated",
            threadId: id,
            runId: started.id,
            providerInstanceId: agyInstance,
            occurredAt: now,
            payload: { ...started, providerThreadId: ptId, status: "failed", completedAt: now },
          },
          {
            id: EventId.make(`event:${started.id}:error`),
            type: "turn-item.updated",
            threadId: id,
            runId: started.id,
            providerInstanceId: agyInstance,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`item:${started.id}:error`),
              threadId: id,
              runId: started.id,
              nodeId: started.rootNodeId!,
              providerThreadId: ptId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1_000,
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "error",
              status: "failed",
              failure: usageLimitError(),
            },
          },
        ],
      });
      const decision = antigravityAccountSwitchRecoveryDecision(
        yield* orchestrator.getThreadProjection(id),
        DateTime.toEpochMillis(now),
      );
      assert.strictEqual(decision.kind, "eligible", name);
      return {
        id,
        retry:
          decision.kind === "eligible"
            ? buildAccountSwitchRetryCommand({
                threadId: id,
                decision,
                commandId: CommandId.make(`${decision.messageId}:1`),
              })
            : undefined!,
      };
    });

  const retryRuns = (id: ThreadId) =>
    Orchestrator.OrchestratorV2.use((orchestrator) =>
      orchestrator
        .getThreadProjection(id)
        .pipe(
          Effect.map((projection) =>
            projection.runs.filter((r) => r.userMessageId.startsWith(ACCOUNT_SWITCH_RETRY_PREFIX)),
          ),
        ),
    );

  it.effect(
    "starts an eligible retry, preserves outputSchema, and suppresses stale retries with zero events and zero receipt",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* ensureProject;

        const schema = {
          type: "object",
          properties: { ok: { type: "boolean" } },
          required: ["ok"],
        } as const;
        const eligible = yield* failedThread("eligible", schema);
        yield* orchestrator.dispatch(eligible.retry);
        const started = yield* retryRuns(eligible.id);
        assert.strictEqual(started.length, 1);
        assert.deepStrictEqual(started[0]!.outputSchema, schema);

        // Racing snooze exits stale with zero events and zero receipt; reusing same commandId succeeds after snooze.
        const snoozed = yield* failedThread("snoozed-race");
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        yield* orchestrator.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make(`snooze:${snoozed.id}`),
          threadId: snoozed.id,
          snoozedUntil: DateTime.formatIso(DateTime.makeUnsafe(nowMs + 60_000)),
        });
        const seqBefore = yield* sink.latestSequence({ threadId: snoozed.id });
        const staleSnooze = yield* orchestrator.dispatch(snoozed.retry);
        assert.deepStrictEqual(staleSnooze.storedEvents, []);
        assert.strictEqual(staleSnooze.sequence, seqBefore);
        assert.deepStrictEqual(yield* retryRuns(snoozed.id), []);
        yield* TestClock.adjust("60 seconds");
        yield* orchestrator.dispatch(snoozed.retry);
        assert.strictEqual((yield* retryRuns(snoozed.id)).length, 1);

        // Provider disabled suppresses with zero events.
        const disabled = yield* failedThread("disabled");
        yield* settings.updateSettings({
          projectSettingsOverrides: {
            [projectId]: { providerInstances: { [agyInstance]: { enabled: false } } },
          },
        });
        const seqDisabled = yield* sink.latestSequence({ threadId: disabled.id });
        const staleDisabled = yield* orchestrator.dispatch(disabled.retry).pipe(
          Effect.ensuring(
            settings
              .updateSettings({
                projectSettingsOverrides: {
                  [projectId]: { providerInstances: { [agyInstance]: { enabled: true } } },
                },
              })
              .pipe(Effect.ignore),
          ),
        );
        assert.deepStrictEqual(staleDisabled.storedEvents, []);
        assert.strictEqual(staleDisabled.sequence, seqDisabled);

        // Concurrent retries with distinct commandIds start at most one run.
        const race = yield* failedThread("concurrent");
        const [r1, r2] = yield* Effect.all(
          [
            orchestrator.dispatch(race.retry),
            orchestrator.dispatch({
              ...race.retry,
              commandId: CommandId.make(`${race.retry.messageId}:2`),
            }),
          ],
          { concurrency: "unbounded" },
        );
        const counts = [r1.storedEvents.length, r2.storedEvents.length].toSorted((a, b) => a - b);
        assert.strictEqual(counts[0], 0);
        assert.isAbove(counts[1]!, 0);
        assert.strictEqual((yield* retryRuns(race.id)).length, 1);

        // Missing thread returns zero events.
        const missingId = ThreadId.make("thread:agy-switch-gate:missing");
        const missingMsg = MessageId.make(`${ACCOUNT_SWITCH_RETRY_PREFIX}${missingId}:run:1`);
        const missingRes = yield* orchestrator.dispatch(
          buildAccountSwitchRetryCommand({
            threadId: missingId,
            decision: {
              kind: "eligible",
              runId: RunId.make("run:1"),
              messageId: missingMsg,
              providerSessionId: null,
              nativeThreadId: null,
            },
            commandId: CommandId.make(`${missingMsg}:1`),
          }),
        );
        assert.deepStrictEqual(missingRes, { sequence: 0, storedEvents: [] });
      }),
  );
});
