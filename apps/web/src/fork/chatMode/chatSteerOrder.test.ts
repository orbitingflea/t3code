import {
  CHAT_REPLY_MESSAGE_ID_PREFIX,
  CHAT_REPLY_TURN_ITEM_ID_PREFIX,
  CHAT_THREAD_TAG,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { applyOrchestrationV2ProjectionEvent } from "@t3tools/client-runtime/state/orchestration-v2-projection";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { deriveMessagesTimelineRows } from "../../components/chat/MessagesTimeline.logic";
import { deriveTimelineEntriesFromVisibleTurnItems } from "../../session-logic";

const threadId = ThreadId.make("chat-steer-web-1");
const projectId = ProjectId.make("project-chat-steer-web");
const instanceId = ProviderInstanceId.make("codex");
const runId = RunId.make("run-1");
const nodeId = NodeId.make("node-1");

const ts = (second: number) =>
  DateTime.makeUnsafe(`2026-12-11T00:00:${String(second).padStart(2, "0")}.000Z`);

function makeBaseProjection(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): OrchestrationV2ThreadProjection {
  return {
    thread: {
      id: threadId,
      projectId,
      title: "Chat Steer Order",
      tags: [CHAT_THREAD_TAG],
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      pullRequests: [],
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "web",
      createdAt: ts(0),
      updatedAt: ts(0),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    runs: [
      {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-5.1-codex" },
        providerThreadId: null,
        userMessageId: MessageId.make("user:u1"),
        rootNodeId: nodeId,
        activeAttemptId: null,
        status: "running",
        requestedAt: ts(0),
        startedAt: ts(0),
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    ],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: items,
    visibleTurnItems: items.map((item, position) => ({
      position,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: item.id,
      item,
    })),
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    updatedAt: ts(3),
  };
}

function timelineMessageIds(projection: OrchestrationV2ThreadProjection): ReadonlyArray<string> {
  const entries = deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems: projection.visibleTurnItems,
    optimisticMessages: [],
  });
  const rows = deriveMessagesTimelineRows({
    timelineEntries: entries,
    isWorking: true,
    chatPresentation: true,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
  });
  return rows.flatMap((row) => (row.kind === "message" ? [row.message.id] : []));
}

describe("Chat web timeline steer order", () => {
  it("preserves [u1, steer, reply] when steer completion keeps its commit ordinal, and confirms an ordinal bump jumps the steer below reply", () => {
    const u1Id = MessageId.make("user:u1");
    const steerId = MessageId.make("user:steer-1");
    const replyId = MessageId.make(`${CHAT_REPLY_MESSAGE_ID_PREFIX}r1`);

    const u1Item: OrchestrationV2TurnItem = {
      id: TurnItemId.make(`turn-item:user:${u1Id}`),
      threadId,
      runId,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1_000_001,
      status: "completed",
      title: null,
      startedAt: ts(1),
      completedAt: ts(1),
      updatedAt: ts(1),
      type: "user_message",
      messageId: u1Id,
      inputIntent: "turn_start",
      text: "Start task",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    };
    const steerItem: OrchestrationV2TurnItem = {
      id: TurnItemId.make(`turn-item:user:${steerId}`),
      threadId,
      runId,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1_000_002,
      status: "pending",
      title: null,
      startedAt: ts(2),
      completedAt: null,
      updatedAt: ts(2),
      type: "user_message",
      messageId: steerId,
      inputIntent: "steer",
      text: "Switch to approach B",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    };
    const replyItem: OrchestrationV2TurnItem = {
      id: TurnItemId.make(`${CHAT_REPLY_TURN_ITEM_ID_PREFIX}r1`),
      threadId,
      runId,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1_000_003,
      status: "completed",
      title: null,
      startedAt: ts(3),
      completedAt: ts(3),
      updatedAt: ts(3),
      type: "assistant_message",
      messageId: replyId,
      text: "Switched to approach B.",
      streaming: false,
    };

    const initial = makeBaseProjection([u1Item, steerItem, replyItem]);
    expect(timelineMessageIds(initial)).toEqual([u1Id, steerId, replyId]);

    // Fixed server event: status completes at the steer's original commit ordinal (1_000_002).
    const afterStableCompletion = applyOrchestrationV2ProjectionEvent(initial, {
      id: EventId.make("evt:steer-stable"),
      type: "turn-item.updated",
      threadId,
      runId,
      nodeId,
      occurredAt: ts(4),
      payload: {
        ...steerItem,
        status: "completed",
        completedAt: ts(4),
        updatedAt: ts(4),
      },
    });
    expect(afterStableCompletion).not.toBeNull();
    expect(timelineMessageIds(afterStableCompletion!)).toEqual([u1Id, steerId, replyId]);

    // Contrast: the old moveTurnItemToEnd ordinal bump (1_000_004) jumps the steer below reply.
    const afterLegacyJump = applyOrchestrationV2ProjectionEvent(initial, {
      id: EventId.make("evt:steer-jumped"),
      type: "turn-item.updated",
      threadId,
      runId,
      nodeId,
      occurredAt: ts(4),
      payload: {
        ...steerItem,
        ordinal: 1_000_004,
        status: "completed",
        completedAt: ts(4),
        updatedAt: ts(4),
      },
    });
    expect(afterLegacyJump).not.toBeNull();
    expect(timelineMessageIds(afterLegacyJump!)).toEqual([u1Id, replyId, steerId]);
  });
});
