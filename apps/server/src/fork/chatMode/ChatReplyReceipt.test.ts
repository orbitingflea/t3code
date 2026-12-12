import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  CHAT_REPLY_MESSAGE_ID_PREFIX,
  CHAT_REPLY_TURN_ITEM_ID_PREFIX,
  CHAT_THREAD_TAG,
  ChatAttachmentId,
  CommandId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as McpAppModelContext from "../../mcpApps/McpAppModelContext.ts";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as ContextHandoffService from "../../orchestration-v2/ContextHandoffService.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderTurnControlService from "../../orchestration-v2/ProviderTurnControlService.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import { filterChatThreadProjection } from "./ChatFilter.ts";
import {
  CHAT_REPLY_CONFLICT_MAX_BYTES,
  CHAT_REPLY_CONFLICT_MAX_MESSAGES,
  annotateChatUserMessageForProvider,
  chatHistoricalMessage,
  chatUserMessageReceiptId,
  excludedChatReceiptRunIds,
  formatChatReplyConflict,
  formatChatUserReceiptTag,
  validateChatReplyAfter,
} from "./ChatReplyReceipt.ts";

const now = DateTime.makeUnsafe("2026-12-07T12:00:00.000Z");
const threadA = ThreadId.make("thread:chat-receipt-a");
const threadB = ThreadId.make("thread:chat-receipt-b");
const runA = RunId.make("run:chat-receipt-a");

function makeUserMessage(
  overrides: Partial<OrchestrationV2ConversationMessage> & {
    readonly id: MessageId;
    readonly text: string;
  },
): OrchestrationV2ConversationMessage {
  return {
    threadId: threadA,
    runId: runA,
    nodeId: NodeId.make("node:1"),
    role: "user",
    attachments: [],
    streaming: false,
    createdBy: "user",
    creationSource: "web",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeUserTurnItem(
  overrides: Partial<Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>> & {
    readonly id: TurnItemId;
    readonly messageId: MessageId;
    readonly text: string;
  },
): Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> {
  return {
    threadId: threadA,
    runId: runA,
    nodeId: NodeId.make("node:1"),
    providerThreadId: ProviderThreadId.make("pthread:1"),
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "user_message",
    inputIntent: "turn_start",
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    ...overrides,
  };
}

describe("ChatReplyReceipt", () => {
  it("derives deterministic unguessable receipt ids scoped by (threadId, messageId)", () => {
    const m1 = MessageId.make("msg:1");
    const m2 = MessageId.make("msg:2");
    const r1 = chatUserMessageReceiptId(threadA, m1);
    const r1Repeat = chatUserMessageReceiptId(threadA, m1);
    const r2 = chatUserMessageReceiptId(threadA, m2);
    const rOtherThread = chatUserMessageReceiptId(threadB, m1);

    assert.match(r1, /^m-[0-9a-f]{12}$/);
    assert.equal(r1, r1Repeat);
    assert.notEqual(r1, r2);
    assert.notEqual(r1, rOtherThread);
  });

  it("annotates only Chat-visible user messages, preserving slash commands and $skill prefixes while skipping provider commands and hidden wakes", () => {
    const m1 = makeUserMessage({ id: MessageId.make("msg:normal"), text: "Hello there" });
    const r1 = chatUserMessageReceiptId(threadA, m1.id);
    assert.equal(
      annotateChatUserMessageForProvider({ chatThread: true, message: m1, text: m1.text }),
      `Hello there\n\n${formatChatUserReceiptTag(r1)}`,
    );
    // Classic threads never receive receipt tags.
    assert.equal(
      annotateChatUserMessageForProvider({ chatThread: false, message: m1, text: m1.text }),
      "Hello there",
    );

    // Attachment-only empty text gets the receipt tag directly.
    const emptyMsg = makeUserMessage({
      id: MessageId.make("msg:empty-img"),
      text: "",
      attachments: [
        {
          type: "image",
          id: ChatAttachmentId.make("att-img"),
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 12,
        },
      ],
    });
    assert.equal(
      annotateChatUserMessageForProvider({ chatThread: true, message: emptyMsg, text: "" }),
      formatChatUserReceiptTag(chatUserMessageReceiptId(threadA, emptyMsg.id)),
    );

    // Leading slash commands and $skill prefixes stay at index 0.
    const slashMsg = makeUserMessage({ id: MessageId.make("msg:slash"), text: "/review staged" });
    const slashAnnotated = annotateChatUserMessageForProvider({
      chatThread: true,
      message: slashMsg,
      text: slashMsg.text,
    });
    assert.isTrue(slashAnnotated.startsWith("/review staged"));
    assert.include(
      slashAnnotated,
      formatChatUserReceiptTag(chatUserMessageReceiptId(threadA, slashMsg.id)),
    );

    const skillMsg = makeUserMessage({ id: MessageId.make("msg:skill"), text: "$deploy ship it" });
    const skillAnnotated = annotateChatUserMessageForProvider({
      chatThread: true,
      message: skillMsg,
      text: skillMsg.text,
    });
    assert.isTrue(skillAnnotated.startsWith("$deploy ship it"));
    assert.include(
      skillAnnotated,
      formatChatUserReceiptTag(chatUserMessageReceiptId(threadA, skillMsg.id)),
    );

    // Exact provider commands (/compact, /logout, /goal) stay untouched.
    for (const commandText of ["/compact", "/logout", "/goal ship v2", "/goal clear"]) {
      const cmdMsg = makeUserMessage({
        id: MessageId.make(`msg:cmd:${commandText}`),
        text: commandText,
      });
      assert.equal(
        annotateChatUserMessageForProvider({
          chatThread: true,
          message: cmdMsg,
          text: commandText,
        }),
        commandText,
      );
    }

    // Hidden internal wakes are untouched.
    const hiddenCases: ReadonlyArray<OrchestrationV2ConversationMessage> = [
      makeUserMessage({
        id: MessageId.make("msg:delegated"),
        text: "child finished",
        createdBy: "agent",
        creationSource: "server",
        delegatedCompletion: { parentRunId: runA, generation: 1, taskIds: [NodeId.make("task:1")] },
      }),
      makeUserMessage({
        id: MessageId.make("msg:sender"),
        text: "from peer thread",
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: threadB,
      }),
      makeUserMessage({
        id: MessageId.make("msg:system"),
        text: "system notice",
        createdBy: "system",
        creationSource: "server",
      }),
      makeUserMessage({
        id: MessageId.make("msg:idle-compact"),
        text: "/compact",
        createdBy: "agent",
        creationSource: "server",
        idleCompaction: "onReturn",
      }),
    ];
    for (const hidden of hiddenCases) {
      assert.equal(
        annotateChatUserMessageForProvider({
          chatThread: true,
          message: hidden,
          text: hidden.text,
        }),
        hidden.text,
      );
    }

    // Scheduled tasks are Chat-visible and receive receipt tags.
    const scheduled = makeUserMessage({
      id: MessageId.make("msg:scheduled"),
      text: "Check status",
      createdBy: "agent",
      creationSource: "server",
      scheduledTaskId: ScheduledTaskId.make("sched:1"),
    });
    assert.include(
      annotateChatUserMessageForProvider({
        chatThread: true,
        message: scheduled,
        text: scheduled.text,
      }),
      formatChatUserReceiptTag(chatUserMessageReceiptId(threadA, scheduled.id)),
    );
  });

  it("annotates same-thread Chat handoff user turn items and skips cross-thread, hidden, or provider-command items", () => {
    const localItem = makeUserTurnItem({
      id: TurnItemId.make("ti:local"),
      messageId: MessageId.make("msg:local"),
      text: "Keep this in mind",
    });
    const localHistorical = chatHistoricalMessage(localItem, threadA, true);
    assert.include(
      localHistorical?.text ?? "",
      formatChatUserReceiptTag(chatUserMessageReceiptId(threadA, localItem.messageId)),
    );

    // Classic mode (chatMode=false) leaves text untouched.
    assert.equal(chatHistoricalMessage(localItem, threadA, false)?.text, "Keep this in mind");

    // Cross-thread item (fork/merge-back) is NOT annotated for threadA.
    const foreignItem = makeUserTurnItem({
      id: TurnItemId.make("ti:foreign"),
      threadId: threadB,
      messageId: MessageId.make("msg:foreign"),
      text: "Parent prompt",
    });
    const foreignHistorical = chatHistoricalMessage(foreignItem, threadA, true);
    assert.equal(foreignHistorical?.text, "Parent prompt");

    // Hidden turn item is NOT annotated.
    const hiddenItem = makeUserTurnItem({
      id: TurnItemId.make("ti:hidden"),
      messageId: MessageId.make("msg:hidden-item"),
      text: "From sibling agent",
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: threadB,
    });
    const hiddenHistorical = chatHistoricalMessage(hiddenItem, threadA, true);
    assert.notInclude(hiddenHistorical?.text ?? "", "t3_chat_msg_id");

    // Provider commands (/compact, /logout, /goal) are NOT annotated in handoffs or counted as receipts.
    const commandItem = makeUserTurnItem({
      id: TurnItemId.make("ti:compact"),
      messageId: MessageId.make("msg:compact"),
      text: "/compact",
    });
    assert.equal(chatHistoricalMessage(commandItem, threadA, true)?.text, "/compact");

    const realUser = makeUserMessage({ id: MessageId.make("msg:real-1"), text: "Do the work" });
    const compactCmd = makeUserMessage({ id: MessageId.make("msg:cmd-compact"), text: "/compact" });
    const goalCmd = makeUserMessage({ id: MessageId.make("msg:cmd-goal"), text: "/goal finish" });
    assert.deepEqual(
      validateChatReplyAfter({
        threadId: threadA,
        after: chatUserMessageReceiptId(threadA, realUser.id),
        userMessages: [realUser, compactCmd, goalCmd],
        excludedRunIds: new Set(),
      }),
      { ok: true },
    );
    assert.deepEqual(
      validateChatReplyAfter({
        threadId: threadA,
        after: "none",
        userMessages: [compactCmd, goalCmd],
        excludedRunIds: new Set(),
      }),
      { ok: true },
    );
  });

  it("validates after without leaking tip on empty/unknown ids, formats stale-draft conflicts, and caps over-budget unread lists while allowing recovery from none", () => {
    const emptyCheck = validateChatReplyAfter({
      threadId: threadA,
      after: "   ",
      userMessages: [],
      excludedRunIds: new Set(),
    });
    assert.isFalse(emptyCheck.ok);

    assert.deepEqual(
      validateChatReplyAfter({
        threadId: threadA,
        after: "none",
        userMessages: [],
        excludedRunIds: new Set(),
      }),
      { ok: true },
    );

    const m1 = makeUserMessage({ id: MessageId.make("msg:u1"), text: "First question" });
    const m2 = makeUserMessage({
      id: MessageId.make("msg:u2"),
      text: "",
      attachments: [
        {
          type: "image",
          id: ChatAttachmentId.make("att-2"),
          name: "error.png",
          mimeType: "image/png",
          sizeBytes: 32,
        },
      ],
    });
    const r1 = chatUserMessageReceiptId(threadA, m1.id);
    const r2 = chatUserMessageReceiptId(threadA, m2.id);

    // Bogus unknown id must NOT leak r1 or r2 or message bodies.
    const bogus = validateChatReplyAfter({
      threadId: threadA,
      after: "m-deadbeef0000",
      userMessages: [m1, m2],
      excludedRunIds: new Set(),
    });
    assert.isFalse(bogus.ok);
    if (!bogus.ok) {
      assert.notInclude(bogus.reason, r1);
      assert.notInclude(bogus.reason, r2);
      assert.notInclude(bogus.reason, "First question");
    }

    // Stale r1 shows m2 first, stale-draft notice in middle, latest msg_id at bottom.
    const stale = validateChatReplyAfter({
      threadId: threadA,
      after: r1,
      userMessages: [m1, m2],
      excludedRunIds: new Set(),
    });
    assert.isFalse(stale.ok);
    if (!stale.ok) {
      assert.include(stale.reason, `[${r2}] user: [attachment: error.png]`);
      assert.notInclude(stale.reason, "First question");
      assert.include(stale.reason, "Your previous draft is now stale");
      assert.include(stale.reason, `Latest user msg_id: ${r2}`);
      assert.isBelow(
        stale.reason.indexOf("[attachment: error.png]"),
        stale.reason.indexOf("Your previous draft is now stale"),
      );
      assert.isBelow(
        stale.reason.indexOf("Your previous draft is now stale"),
        stale.reason.indexOf(`Latest user msg_id: ${r2}`),
      );
    }

    // Recovery from "none" on a long thread (>20 messages) caps inlined count and still gives latest msg_id.
    const manyMessages = Array.from({ length: 30 }, (_, index) =>
      makeUserMessage({
        id: MessageId.make(`msg:many:${index}`),
        text: `Follow-up #${index}`,
      }),
    );
    const latestManyReceipt = chatUserMessageReceiptId(threadA, manyMessages.at(-1)!.id);
    const overCount = validateChatReplyAfter({
      threadId: threadA,
      after: "none",
      userMessages: manyMessages,
      excludedRunIds: new Set(),
    });
    assert.isFalse(overCount.ok);
    if (!overCount.ok) {
      assert.isAtMost(Buffer.byteLength(overCount.reason, "utf8"), CHAT_REPLY_CONFLICT_MAX_BYTES);
      assert.include(
        overCount.reason,
        `(${30 - CHAT_REPLY_CONFLICT_MAX_MESSAGES} earlier unread message(s) omitted; showing the latest ${CHAT_REPLY_CONFLICT_MAX_MESSAGES})`,
      );
      assert.notInclude(overCount.reason, "Follow-up #0");
      assert.include(overCount.reason, "Follow-up #29");
      assert.include(overCount.reason, `Latest user msg_id: ${latestManyReceipt}`);
    }

    // Oversized single message with multi-byte UTF-8 stays strictly under 16 KiB with valid UTF-16 and latest msg_id.
    const hugeMsg = makeUserMessage({
      id: MessageId.make("msg:huge"),
      text: "🔥中文".repeat(5_000),
    });
    const hugeReceipt = chatUserMessageReceiptId(threadA, hugeMsg.id);
    const overBytes = formatChatReplyConflict([{ message: hugeMsg, receiptId: hugeReceipt }]);
    assert.isAtMost(Buffer.byteLength(overBytes, "utf8"), CHAT_REPLY_CONFLICT_MAX_BYTES);
    assert.include(overBytes, "... [truncated]");
    assert.include(overBytes, `Latest user msg_id: ${hugeReceipt}`);
    assert.equal(overBytes.isWellFormed(), true);
  });

  it("excludes rolled_back runs and unstarted cancelled runs while keeping started cancelled runs", () => {
    const runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status" | "startedAt">> = [
      { id: RunId.make("run:rolled-back"), status: "rolled_back", startedAt: now },
      { id: RunId.make("run:cancelled-queued"), status: "cancelled", startedAt: null },
      { id: RunId.make("run:cancelled-started"), status: "cancelled", startedAt: now },
      { id: RunId.make("run:queued"), status: "queued", startedAt: null },
    ];
    const excluded = excludedChatReceiptRunIds(runs);
    assert.isTrue(excluded.has(RunId.make("run:rolled-back")));
    assert.isTrue(excluded.has(RunId.make("run:cancelled-queued")));
    assert.isFalse(excluded.has(RunId.make("run:cancelled-started")));
    assert.isFalse(excluded.has(RunId.make("run:queued")));
  });

  it.effect(
    "ContextHandoffService annotates Chat handoff user items and leaves Classic handoffs untouched",
    () =>
      Effect.gen(function* () {
        const handoffService = yield* ContextHandoffService.ContextHandoffServiceV2;
        const item = makeUserTurnItem({
          id: TurnItemId.make("ti:handoff-u1"),
          messageId: MessageId.make("msg:handoff-u1"),
          text: "Remember this requirement",
        });
        const expectedTag = formatChatUserReceiptTag(
          chatUserMessageReceiptId(threadA, item.messageId),
        );

        const chatHandoff = yield* handoffService.prepareProviderHandoff({
          threadId: threadA,
          targetRunId: RunId.make("run:target"),
          transferId: null,
          fromProviderThreadIds: [ProviderThreadId.make("pthread:1")],
          toProviderThreadId: ProviderThreadId.make("pthread:2"),
          fromProviderInstanceId: ProviderInstanceId.make("codex"),
          toProviderInstanceId: ProviderInstanceId.make("claudeAgent"),
          coveredRunOrdinals: { from: 1, to: 1 },
          strategy: "full_thread_summary",
          items: [item],
          chatMode: true,
          createdAt: now,
        });
        assert.include(chatHandoff.history?.messages[0]?.text ?? "", expectedTag);

        const classicHandoff = yield* handoffService.prepareProviderHandoff({
          threadId: threadA,
          targetRunId: RunId.make("run:target"),
          transferId: null,
          fromProviderThreadIds: [ProviderThreadId.make("pthread:1")],
          toProviderThreadId: ProviderThreadId.make("pthread:2"),
          fromProviderInstanceId: ProviderInstanceId.make("codex"),
          toProviderInstanceId: ProviderInstanceId.make("claudeAgent"),
          coveredRunOrdinals: { from: 1, to: 1 },
          strategy: "full_thread_summary",
          items: [item],
          createdAt: now,
        });
        assert.notInclude(classicHandoff.history?.messages[0]?.text ?? "", "t3_chat_msg_id");
      }).pipe(
        Effect.provide(
          ContextHandoffService.layer.pipe(
            Layer.provide(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer))),
          ),
        ),
      ),
  );

  it.effect(
    "ProviderTurnControlService.steer annotates Chat-visible user steers and skips Classic and hidden steers",
    () =>
      Effect.gen(function* () {
        const steeredTexts: Array<string> = [];
        const sessionId = ProviderSessionId.make("session:steer-chat");
        const providerThreadId = ProviderThreadId.make("pthread:steer-chat");
        const providerTurnId = ProviderTurnId.make("pturn:steer-chat");
        const attemptId = RunAttemptId.make("attempt:steer-chat");
        const instanceId = ProviderInstanceId.make("codex");
        const modelSelection = { instanceId, model: "gpt-5.1-codex" };

        const runSteer = (input: {
          readonly tags?: ReadonlyArray<string>;
          readonly message: OrchestrationV2ConversationMessage;
        }) =>
          Effect.gen(function* () {
            const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
            yield* control.steer({
              threadId: input.message.threadId,
              providerSessionId: sessionId,
              providerThreadId,
              providerTurnId,
              messageId: input.message.id,
            });
          }).pipe(
            Effect.provide(
              ProviderTurnControlService.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    Layer.mock(EventSink.EventSinkV2)({}),
                    McpAppModelContext.layerEmpty,
                    Layer.mock(ProjectionStore.ProjectionStoreV2)({
                      getProviderControlContext: () =>
                        Effect.succeed({
                          thread: {
                            id: input.message.threadId,
                            projectId: ProjectId.make("proj:steer"),
                            title: "Steer",
                            providerInstanceId: instanceId,
                            modelSelection,
                            runtimeMode: "full-access" as const,
                            interactionMode: "default" as const,
                            branch: null,
                            worktreePath: null,
                            activeProviderThreadId: providerThreadId,
                            pullRequests: [],
                            lineage: {
                              parentThreadId: null,
                              relationshipToParent: null,
                              rootThreadId: input.message.threadId,
                            },
                            forkedFrom: null,
                            ...(input.tags === undefined ? {} : { tags: input.tags }),
                            createdBy: "user" as const,
                            creationSource: "web" as const,
                            createdAt: now,
                            updatedAt: now,
                            archivedAt: null,
                            settledOverride: null,
                            settledAt: null,
                            snoozedUntil: null,
                            snoozedAt: null,
                            lastVisitedAt: null,
                            deletedAt: null,
                          },
                          providerThread: {
                            id: providerThreadId,
                            driver: ProviderDriverKind.make("codex"),
                            providerInstanceId: instanceId,
                            providerSessionId: sessionId,
                            appThreadId: input.message.threadId,
                            ownerNodeId: null,
                            nativeThreadRef: null,
                            nativeConversationHeadRef: null,
                            status: "active" as const,
                            firstRunOrdinal: 1,
                            lastRunOrdinal: 1,
                            handoffIds: [],
                            forkedFrom: null,
                            createdAt: now,
                            updatedAt: now,
                          },
                          providerTurn: {
                            id: providerTurnId,
                            providerThreadId,
                            nodeId: NodeId.make("node:steer"),
                            runAttemptId: attemptId,
                            nativeTurnRef: null,
                            ordinal: 1,
                            status: "running" as const,
                            startedAt: now,
                            completedAt: null,
                          },
                          attempt: undefined,
                          message: input.message,
                          run: {
                            id: runA,
                            threadId: input.message.threadId,
                            ordinal: 1,
                            providerInstanceId: instanceId,
                            modelSelection,
                            providerThreadId,
                            userMessageId: MessageId.make("msg:root"),
                            rootNodeId: NodeId.make("node:steer"),
                            activeAttemptId: attemptId,
                            status: "running" as const,
                            requestedAt: now,
                            startedAt: now,
                            completedAt: null,
                            checkpointId: null,
                            contextHandoffId: null,
                          },
                        }),
                    }),
                    Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
                      get: () =>
                        Effect.succeedSome({
                          steerTurn: (turnInput: { readonly message: { readonly text: string } }) =>
                            Effect.sync(() => {
                              steeredTexts.push(turnInput.message.text);
                            }),
                        } as never),
                    }),
                  ),
                ),
              ),
            ),
          );

        const chatSteerMsg = makeUserMessage({
          id: MessageId.make("msg:steer-chat-1"),
          text: "$review focus on races",
        });
        yield* runSteer({ tags: [CHAT_THREAD_TAG], message: chatSteerMsg });

        const classicSteerMsg = makeUserMessage({
          id: MessageId.make("msg:steer-classic-1"),
          text: "Classic steer",
        });
        yield* runSteer({ message: classicSteerMsg });

        const hiddenSteerMsg = makeUserMessage({
          id: MessageId.make("msg:steer-hidden-1"),
          text: "Peer wake",
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: threadB,
        });
        yield* runSteer({ tags: [CHAT_THREAD_TAG], message: hiddenSteerMsg });

        const expectedReceipt = chatUserMessageReceiptId(threadA, chatSteerMsg.id);
        expect(steeredTexts).toEqual([
          `$review focus on races\n\n${formatChatUserReceiptTag(expectedReceipt)}`,
          "Classic steer",
          `[T3 Code: the agent in T3 thread "${threadB}" sent this message, not the user.]\n\nPeer wake`,
        ]);
      }),
  );

  it.effect(
    "ProviderTurnStartService + ProviderTurnControlService end-to-end annotates Chat turns/steers without persisting tags and leaves Classic turns untouched",
    () => {
      const instanceId = ProviderInstanceId.make("codex");
      const driver = ProviderDriverKind.make("codex");
      const selection = { instanceId, model: "gpt-5.1-codex" };
      const capabilities = {
        ...CodexProviderCapabilitiesV2,
        turns: { ...CodexProviderCapabilitiesV2.turns, supportsActiveSteering: true },
      };
      const startedTexts: Array<{ readonly threadId: ThreadId; readonly text: string }> = [];
      const steeredTexts: Array<{ readonly threadId: ThreadId; readonly text: string }> = [];
      const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
        instanceId,
        driver,
        getCapabilities: () => Effect.succeed(capabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: (input) =>
          Effect.gen(function* () {
            const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
            const startTurn = (turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
              Effect.gen(function* () {
                startedTexts.push({ threadId: turn.threadId, text: turn.message.text });
                yield* Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: {
                    id: ProviderTurnId.make(`pturn:${turn.attemptId}`),
                    providerThreadId: turn.providerThread.id,
                    nodeId: turn.rootNodeId,
                    runAttemptId: turn.attemptId,
                    nativeTurnRef: {
                      driver,
                      nativeId: `native:${turn.attemptId}`,
                      strength: "strong",
                    },
                    ordinal: turn.providerTurnOrdinal,
                    status: "running",
                    startedAt: now,
                    completedAt: null,
                  },
                });
              });
            return {
              instanceId,
              driver,
              providerSessionId: input.providerSessionId,
              providerSession: {
                id: input.providerSessionId,
                driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd: "/repo",
                model: selection.model,
                capabilities,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.fromQueue(events),
              ensureThread: ({ threadId }) =>
                Effect.succeed({
                  id: ProviderThreadId.make(`pthread:${threadId}`),
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: input.providerSessionId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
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
              startTurn,
              compactThread: startTurn,
              steerTurn: (turn) =>
                Effect.sync(() => {
                  steeredTexts.push({ threadId: turn.threadId, text: turn.message.text });
                }),
              interruptTurn: () => Effect.void,
              respondToRuntimeRequest: () => Effect.void,
              readThreadSnapshot: () => Effect.die("unused"),
              rollbackThread: () => Effect.die("unused"),
              forkThread: () => Effect.die("unused"),
            } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
          }),
      };

      const layer = ProviderReplayHarness.layerWithRegistry(
        { name: "chat-receipt-e2e" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { runEffectWorker: false },
      );

      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const projectId = ProjectId.make("project:receipt-e2e");
        const chatThreadId = ThreadId.make("thread:receipt-e2e-chat");
        const classicThreadId = ThreadId.make("thread:receipt-e2e-classic");

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:e2e:create-chat"),
          threadId: chatThreadId,
          projectId,
          title: "Chat E2E",
          modelSelection: selection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          chat: true,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:e2e:create-classic"),
          threadId: classicThreadId,
          projectId,
          title: "Classic E2E",
          modelSelection: selection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });

        const chatMsg1 = MessageId.make("msg:e2e:chat-1");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:e2e:chat-1"),
          threadId: chatThreadId,
          messageId: chatMsg1,
          text: "$deploy check prod",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const classicMsg1 = MessageId.make("msg:e2e:classic-1");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:e2e:classic-1"),
          threadId: classicThreadId,
          messageId: classicMsg1,
          text: "Classic hello",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();

        const r1 = chatUserMessageReceiptId(chatThreadId, chatMsg1);
        expect(startedTexts).toEqual([
          {
            threadId: chatThreadId,
            text: `$deploy check prod\n\n${formatChatUserReceiptTag(r1)}`,
          },
          { threadId: classicThreadId, text: "Classic hello" },
        ]);

        // Steer a human follow-up into the active Chat run -> delivered with its own receipt tag
        // and immediately blocks chat.reply.publish using stale r1.
        const runningProjection = yield* orchestrator.getThreadProjection(chatThreadId);
        const activeRun = runningProjection.runs[0]!;
        const steerMsg = MessageId.make("msg:e2e:chat-steer");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:e2e:chat-steer"),
          threadId: chatThreadId,
          messageId: steerMsg,
          text: "Hold off on prod",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: activeRun.id },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();

        const rSteer = chatUserMessageReceiptId(chatThreadId, steerMsg);
        expect(steeredTexts).toEqual([
          {
            threadId: chatThreadId,
            text: `Hold off on prod\n\n${formatChatUserReceiptTag(rSteer)}`,
          },
        ]);

        const staleReject = yield* orchestrator
          .dispatch({
            type: "chat.reply.publish",
            commandId: CommandId.make("cmd:e2e:stale-reply"),
            threadId: chatThreadId,
            runId: activeRun.id,
            nodeId: activeRun.rootNodeId!,
            messageId: MessageId.make(`${CHAT_REPLY_MESSAGE_ID_PREFIX}stale`),
            turnItemId: TurnItemId.make(`${CHAT_REPLY_TURN_ITEM_ID_PREFIX}stale`),
            after: r1,
            text: "Deploying now!",
            attachments: [],
          })
          .pipe(Effect.flip);
        assert.equal(staleReject._tag, "OrchestratorCommandRejectedError");
        assert.include(String(staleReject.cause), "Hold off on prod");
        assert.include(String(staleReject.cause), `Latest user msg_id: ${rSteer}`);

        yield* orchestrator.dispatch({
          type: "chat.reply.publish",
          commandId: CommandId.make("cmd:e2e:fresh-reply"),
          threadId: chatThreadId,
          runId: activeRun.id,
          nodeId: activeRun.rootNodeId!,
          messageId: MessageId.make(`${CHAT_REPLY_MESSAGE_ID_PREFIX}fresh`),
          turnItemId: TurnItemId.make(`${CHAT_REPLY_TURN_ITEM_ID_PREFIX}fresh`),
          after: rSteer,
          text: "Holding off on prod as requested.",
          attachments: [],
        });

        // Filtered Chat projection never exposes any receipt tag or receipt id.
        const finalProjection = filterChatThreadProjection(
          yield* orchestrator.getThreadProjection(chatThreadId),
        );
        const projectedJson = JSON.stringify(finalProjection);
        assert.notInclude(projectedJson, "t3_chat_msg_id");
        assert.notInclude(projectedJson, r1);
        assert.notInclude(projectedJson, rSteer);
      }).pipe(Effect.provide(layer));
    },
  );
});
