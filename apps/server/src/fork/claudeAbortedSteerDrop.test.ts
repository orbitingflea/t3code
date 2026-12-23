import type { SDKMessage, SDKResultMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ClaudeSettings,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as TestClock from "effect/testing/TestClock";

import * as ClaudeAdapter from "../orchestration-v2/Adapters/ClaudeAdapter.ts";

const NATIVE_SESSION_ID = "00000000-0000-4000-8000-000000000235";
const DEFAULT_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const MODEL_SELECTION = {
  instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
  model: "claude-sonnet-4-6",
  options: [],
} satisfies ModelSelection;

const testLayer = Layer.mergeAll(
  IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
  McpProviderSessions.layer,
  NodeServices.layer,
  NodeCrypto.layer,
);

const sdkFrame = (frame: Record<string, unknown>): SDKMessage => frame as unknown as SDKMessage;

const makeAssistantFrame = (uuid: string, text: string): SDKMessage =>
  sdkFrame({
    type: "assistant",
    uuid,
    session_id: NATIVE_SESSION_ID,
    parent_tool_use_id: null,
    message: {
      id: `msg-${uuid}`,
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4-6",
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  });

const makeResultFrame = (input: {
  readonly uuid: string;
  readonly result: string;
  readonly terminalReason?: string;
  readonly userMessageUuids?: ReadonlyArray<string>;
  readonly usage: {
    readonly input_tokens: number;
    readonly output_tokens: number;
    readonly cache_creation_input_tokens: number;
    readonly cache_read_input_tokens: number;
  };
}): SDKResultMessage =>
  sdkFrame({
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: 100,
    duration_api_ms: 80,
    num_turns: 1,
    result: input.result,
    stop_reason: "end_turn",
    ...(input.terminalReason === undefined ? {} : { terminal_reason: input.terminalReason }),
    ...(input.userMessageUuids === undefined ? {} : { user_message_uuids: input.userMessageUuids }),
    total_cost_usd: 0.01,
    usage: input.usage,
    modelUsage: {},
    permission_denials: [],
    uuid: input.uuid,
    session_id: NATIVE_SESSION_ID,
  }) as SDKResultMessage;

const makeHarness = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const workDir = yield* fileSystem.makeTempDirectoryScoped({
    prefix: "t3-claude-aborted-steer-drop-",
  });
  const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: workDir,
  });
  const sdkMessages = yield* Queue.unbounded<SDKMessage>();
  const processedMessages = new WeakMap<SDKMessage, Deferred.Deferred<void>>();
  const offeredMessages: Array<SDKUserMessage> = [];
  const events: Array<ProviderAdapter.ProviderAdapterEvent> = [];
  const terminalReceipts =
    yield* Queue.unbounded<
      Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }>
    >();

  const offerAndWait = Effect.fnUntraced(function* (message: SDKMessage) {
    const processed = yield* Deferred.make<void>();
    processedMessages.set(message, processed);
    yield* Queue.offer(sdkMessages, message);
    yield* Deferred.await(processed);
  });

  const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
    instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
    settings: DEFAULT_SETTINGS,
    environment: {},
    attachmentsDir: workDir,
    fileSystem,
    path,
    random: yield* SecureRandom.SecureRandom,
    idAllocator,
    continuationRequests: { offer: () => Effect.void },
    queryRunner: {
      allocateSessionId: Effect.succeed(NATIVE_SESSION_ID),
      open: () =>
        Effect.succeed({
          messages: Stream.fromQueue(sdkMessages).pipe(
            Stream.flatMap((message) =>
              Stream.make(message).pipe(
                Stream.concat(
                  Stream.fromEffect(
                    Effect.suspend(() => {
                      const processed = processedMessages.get(message);
                      return processed === undefined
                        ? Effect.void
                        : Deferred.succeed(processed, undefined);
                    }),
                  ).pipe(Stream.drain),
                ),
              ),
            ),
          ),
          offer: (message) =>
            Effect.sync(() => {
              offeredMessages.push(message);
            }),
          setModel: () => Effect.void,
          applyFlagSettings: () => Effect.void,
          setPermissionMode: () => Effect.void,
          renameSession: () => Effect.void,
          backgroundTasks: () => Effect.succeed(false),
          hasListeningServer: Effect.succeed(false),
          mcpServerStatus: Effect.succeed([]),
          readMcpResource: () => Effect.die("unused"),
          callMcpTool: () => Effect.die("unused"),
          mcpAuthenticate: () => Effect.die("unused"),
          mcpSubmitOAuthCallbackUrl: () => Effect.die("unused"),
          reconnectMcpServer: () => Effect.die("unused"),
          listPermissionRules: Effect.succeed([]),
          stopTask: () => Effect.void,
          interrupt: Effect.void,
          close: Effect.void,
        }),
      forkSession: () => Effect.die("unused"),
      subagentLaunchToolUseId: () => Effect.succeed(null),
      subagentModel: () => Effect.succeed(null),
      assertComplete: Effect.void,
    },
  });

  const threadId = ThreadId.make("thread-claude-aborted-steer-drop");
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-aborted-steer-drop"),
    modelSelection: MODEL_SELECTION,
    runtimePolicy,
    promptSuggestions: Effect.succeed(false),
  });
  const providerThread = yield* runtime.ensureThread({
    threadId,
    modelSelection: MODEL_SELECTION,
    runtimePolicy,
  });
  yield* runtime.events.pipe(
    Stream.runForEach((event) =>
      Effect.gen(function* () {
        events.push(event);
        if (event.type === "turn.terminal") {
          yield* Queue.offer(terminalReceipts, event);
        }
      }),
    ),
    Effect.forkScoped,
  );

  const startTurn = (attemptTag: string) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const attemptId = RunAttemptId.make(`attempt-${attemptTag}`);
      const appThread: OrchestrationV2AppThread = {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId: ProjectId.make("project-aborted-steer-drop"),
        title: "Aborted steer drop test",
        providerInstanceId: ProviderInstanceId.make(ClaudeAdapter.CLAUDE_PROVIDER),
        modelSelection: MODEL_SELECTION,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: providerThread.id,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: threadId,
        },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      };
      const turnInput: ProviderAdapter.ProviderAdapterTurnInput = {
        appThread,
        threadId,
        runId: RunId.make(`run-${attemptTag}`),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId,
        rootNodeId: NodeId.make(`node-${attemptTag}`),
        providerThread: providerThread as OrchestrationV2ProviderThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make(`message-${attemptTag}`),
          text: "Inspect the server.",
          attachments: [],
        },
        modelSelection: MODEL_SELECTION,
        runtimePolicy,
      };
      yield* runtime.startTurn(turnInput);
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ClaudeAdapter.CLAUDE_PROVIDER,
        nativeTurnId: `turn:${attemptId}`,
      });
      return { turnInput, providerTurnId };
    });

  const steer = (
    turnInput: ProviderAdapter.ProviderAdapterTurnInput,
    providerTurnId: ProviderAdapter.ProviderAdapterSteerInput["providerTurnId"],
    messageId: string,
    text: string,
  ) =>
    runtime.steerTurn({
      threadId,
      runId: turnInput.runId,
      providerThread,
      providerTurnId,
      message: {
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make(messageId),
        text,
        attachments: [],
      },
    });

  const promptUuid = (index: number): string => {
    const uuid = offeredMessages[index]?.uuid;
    if (typeof uuid !== "string") {
      assert.fail(`expected offered prompt uuid at index ${index}`);
    }
    return uuid;
  };

  const offerLifecycle = (index: number, state: string, uuid: string) =>
    offerAndWait(
      sdkFrame({
        type: "command_lifecycle",
        command_uuid: promptUuid(index),
        state,
        uuid,
        session_id: NATIVE_SESSION_ID,
      }),
    );

  const takeTerminal = Effect.gen(function* () {
    const waiter = yield* Queue.take(terminalReceipts).pipe(
      Effect.timeoutOption("1 second"),
      Effect.forkScoped,
    );
    yield* Effect.yieldNow;
    yield* TestClock.adjust("1 second");
    const terminal = yield* Fiber.join(waiter);
    if (Option.isNone(terminal)) {
      assert.fail("expected turn to settle with a turn.terminal event");
    }
    return terminal.value;
  });

  return {
    sdkMessages,
    events,
    terminalReceipts,
    takeTerminal,
    offerAndWait,
    startTurn,
    steer,
    promptUuid,
    offerLifecycle,
    terminalEvents: () =>
      events.filter(
        (
          event,
        ): event is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }> =>
          event.type === "turn.terminal",
      ),
  };
});

describe("ClaudeAdapter aborted result with dropped steer", () => {
  it.effect.each(
    (["aborted_streaming", "aborted_tools"] as const).flatMap((terminalReason) =>
      (["cancelled", "discarded", "refused"] as const).map((dropState) => ({
        terminalReason,
        dropState,
      })),
    ),
  )(
    "settles as interrupted when $terminalReason is followed by a $dropState steer on an open session",
    ({ terminalReason, dropState }) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        const { turnInput, providerTurnId } = yield* harness.startTurn(
          `${terminalReason}-${dropState}`,
        );
        yield* harness.steer(turnInput, providerTurnId, "steer-1", "Check the logs too.");

        if (terminalReason === "aborted_streaming") {
          yield* harness.offerAndWait(
            makeAssistantFrame("00000000-0000-4000-8000-000000001001", "Partial answer"),
          );
        }

        yield* harness.offerAndWait(
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000001002",
            result: "",
            terminalReason,
            usage: {
              input_tokens: 600,
              output_tokens: 40,
              cache_creation_input_tokens: 500,
              cache_read_input_tokens: 2000,
            },
          }),
        );
        assert.lengthOf(harness.terminalEvents(), 0);

        yield* harness.offerLifecycle(1, dropState, "00000000-0000-4000-8000-000000001003");

        const terminal = yield* harness.takeTerminal;
        assert.equal(terminal.status, "interrupted");
        assert.equal(terminal.failure, null);
        assert.equal(terminal.threadDisposition, "reusable");
        assert.lengthOf(harness.terminalEvents(), 1);

        const steerEvents = harness.events.filter(
          (event) => event.type === "steer.updated" && event.messageId === "steer-1",
        );
        assert.isFalse(
          steerEvents.some(
            (event) =>
              event.type === "steer.updated" &&
              (event.status === "completed" || event.status === "cancelled"),
          ),
        );
        assert.isFalse(
          harness.events.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "system_notice" &&
              event.turnItem.title === "Steer delivery not confirmed",
          ),
        );

        const turnUpdate = harness.events.findLast(
          (event) => event.type === "provider_turn.updated",
        );
        assert.deepEqual(
          turnUpdate?.type === "provider_turn.updated"
            ? turnUpdate.providerTurn.turnTokenUsage
            : undefined,
          {
            usageScope: "main_agent",
            usageStatus: "partial",
            hasSubagents: false,
            inputTokens: 3100,
            outputTokens: 40,
            cachedInputTokens: 2000,
            cacheCreationTokens: 500,
            ...(terminalReason === "aborted_streaming" ? { models: ["claude-sonnet-4-6"] } : {}),
          },
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "waits until all pending steers are dropped after an aborted result before settling",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        const { turnInput, providerTurnId } = yield* harness.startTurn("two-drops");
        yield* harness.steer(turnInput, providerTurnId, "steer-1", "First steer.");
        yield* harness.steer(turnInput, providerTurnId, "steer-2", "Second steer.");

        yield* harness.offerAndWait(
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000002001",
            result: "",
            terminalReason: "aborted_tools",
            usage: {
              input_tokens: 100,
              output_tokens: 20,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
          }),
        );
        yield* harness.offerLifecycle(1, "cancelled", "00000000-0000-4000-8000-000000002002");
        assert.lengthOf(harness.terminalEvents(), 0);

        yield* harness.offerLifecycle(2, "discarded", "00000000-0000-4000-8000-000000002003");
        const terminal = yield* harness.takeTerminal;
        assert.equal(terminal.status, "interrupted");
        assert.lengthOf(harness.terminalEvents(), 1);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "keeps the turn open when one steer starts after an aborted result and another steer is dropped",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        const { turnInput, providerTurnId } = yield* harness.startTurn("start-and-drop");
        yield* harness.steer(turnInput, providerTurnId, "steer-started", "Run tests.");
        yield* harness.steer(turnInput, providerTurnId, "steer-dropped", "Also check lint.");

        yield* harness.offerAndWait(
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000003001",
            result: "",
            terminalReason: "aborted_streaming",
            usage: {
              input_tokens: 600,
              output_tokens: 40,
              cache_creation_input_tokens: 500,
              cache_read_input_tokens: 2000,
            },
          }),
        );
        yield* harness.offerLifecycle(1, "started", "00000000-0000-4000-8000-000000003002");
        yield* harness.offerLifecycle(2, "cancelled", "00000000-0000-4000-8000-000000003003");
        assert.lengthOf(harness.terminalEvents(), 0);

        yield* harness.offerAndWait(
          makeAssistantFrame("00000000-0000-4000-8000-000000003004", "Tests passed."),
        );
        yield* harness.offerAndWait(
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000003005",
            result: "Tests passed.",
            usage: {
              input_tokens: 100,
              output_tokens: 10,
              cache_creation_input_tokens: 200,
              cache_read_input_tokens: 300,
            },
          }),
        );

        const terminal = yield* harness.takeTerminal;
        assert.equal(terminal.status, "completed");
        assert.lengthOf(harness.terminalEvents(), 1);

        const turnUpdate = harness.events.findLast(
          (event) => event.type === "provider_turn.updated",
        );
        assert.deepEqual(
          turnUpdate?.type === "provider_turn.updated"
            ? turnUpdate.providerTurn.turnTokenUsage
            : undefined,
          {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 3700,
            outputTokens: 50,
            cachedInputTokens: 2300,
            cacheCreationTokens: 700,
            models: ["claude-sonnet-4-6"],
          },
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "preserves aborted segment usage when the query exits before a pending steer is read",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        const { turnInput, providerTurnId } = yield* harness.startTurn("exit-after-abort");
        yield* harness.steer(turnInput, providerTurnId, "steer-1", "Check the logs too.");

        yield* harness.offerAndWait(
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000004001",
            result: "",
            terminalReason: "aborted_tools",
            usage: {
              input_tokens: 600,
              output_tokens: 40,
              cache_creation_input_tokens: 500,
              cache_read_input_tokens: 2000,
            },
          }),
        );
        yield* Queue.shutdown(harness.sdkMessages);

        const terminal = yield* harness.takeTerminal;
        assert.equal(terminal.status, "failed");
        const turnUpdate = harness.events.findLast(
          (event) => event.type === "provider_turn.updated",
        );
        assert.deepEqual(
          turnUpdate?.type === "provider_turn.updated"
            ? turnUpdate.providerTurn.turnTokenUsage
            : undefined,
          {
            usageScope: "main_agent",
            usageStatus: "partial",
            hasSubagents: false,
            inputTokens: 3100,
            outputTokens: 40,
            cachedInputTokens: 2000,
            cacheCreationTokens: 500,
          },
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("ends a steered turn on an aborted result once no steer is left", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      const { turnInput, providerTurnId } = yield* harness.startTurn("steer-taken-abort");
      yield* harness.steer(
        turnInput,
        providerTurnId,
        "message-steer-taken-abort",
        "Include the hierarchy mock.",
      );
      const steerUuid = harness.promptUuid(1);
      yield* harness.offerAndWait(
        makeAssistantFrame("00000000-0000-4000-8000-000000000910", "Checked the settings."),
      );
      yield* harness.offerAndWait(
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000911",
          result: "",
          terminalReason: "aborted_tools",
          userMessageUuids: [harness.promptUuid(0), steerUuid],
          usage: {
            input_tokens: 100,
            output_tokens: 20,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        }),
      );
      const terminal = yield* harness.takeTerminal;
      assert.equal(terminal.status, "interrupted");
      assert.lengthOf(harness.terminalEvents(), 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
