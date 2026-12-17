import {
  CHAT_THREAD_TAG,
  chatReplyTurnItemIdForMessageId,
  isChatReplyMessageId,
  isChatReplyTurnItemId,
  isChatThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type ProviderInstanceId,
  type RunId,
  type NodeId,
  type ThreadId,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import {
  chatReplyEditWindow,
  chatReplyEditRecords,
  excludedChatReceiptRunIds,
  validateChatReplyAfter,
  visibleChatUserMessagesForReceipt,
} from "./ChatReplyReceipt.ts";
import { pendingAcknowledgedSteerTurnItems } from "./ChatSteerOrder.ts";

export function chatThreadInitialTags(chat: boolean | undefined): {
  readonly tags?: ReadonlyArray<string>;
} {
  return chat === true ? { tags: [CHAT_THREAD_TAG] } : {};
}

function reservedChatTagRejection(tag: string): string | undefined {
  return tag === CHAT_THREAD_TAG
    ? `Tag "${CHAT_THREAD_TAG}" is fixed at thread creation and cannot be changed.`
    : undefined;
}

export function rejectReservedChatTag<E>(
  command: { readonly type: string; readonly tag?: string },
  makeError: (cause: string) => E,
): Effect.Effect<void, E> {
  if (command.type !== "thread.tag.set" || command.tag === undefined) return Effect.void;
  const reason = reservedChatTagRejection(command.tag);
  return reason === undefined ? Effect.void : Effect.fail(makeError(reason));
}

type ChatReplyPlannedEvent =
  | {
      readonly type: "message.updated";
      readonly threadId: ThreadId;
      readonly runId?: RunId;
      readonly nodeId?: NodeId;
      readonly providerInstanceId: ProviderInstanceId;
      readonly occurredAt: DateTime.Utc;
      readonly payload: OrchestrationV2ConversationMessage;
    }
  | {
      readonly type: "turn-item.updated";
      readonly threadId: ThreadId;
      readonly runId?: RunId;
      readonly nodeId?: NodeId;
      readonly providerInstanceId: ProviderInstanceId;
      readonly occurredAt: DateTime.Utc;
      readonly payload: OrchestrationV2TurnItem;
    };

type ChatReplyPlanResult =
  | { readonly ok: true; readonly events: ReadonlyArray<ChatReplyPlannedEvent> }
  | { readonly ok: false; readonly reason: string };

function isActiveChatRunStatus(status: OrchestrationV2Run["status"]): boolean {
  return (
    status === "preparing" || status === "starting" || status === "running" || status === "waiting"
  );
}

function planChatReplyPublish(input: {
  readonly command: Extract<
    OrchestrationV2InternalCommand,
    { readonly type: "chat.reply.publish" }
  >;
  readonly thread: OrchestrationV2AppThread;
  readonly run: OrchestrationV2Run | undefined;
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"] | null;
  readonly existingMessage: OrchestrationV2ConversationMessage | undefined;
  readonly existingTurnItem: OrchestrationV2TurnItem | undefined;
  readonly userMessages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly pendingSteerItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly excludedRunIds: ReadonlySet<RunId>;
  readonly ordinal: number;
  readonly now: DateTime.Utc;
}): ChatReplyPlanResult {
  const { command, thread, run, now } = input;
  if (thread.deletedAt !== null) {
    return { ok: false, reason: `Thread ${command.threadId} is deleted.` };
  }
  if (thread.archivedAt !== null) {
    return { ok: false, reason: `Thread ${command.threadId} is archived.` };
  }
  if (!isChatThread(thread)) {
    return { ok: false, reason: `Thread ${command.threadId} is not a Chat thread.` };
  }
  if (!isChatReplyMessageId(command.messageId)) {
    return { ok: false, reason: `Message ${command.messageId} is not a valid Chat reply id.` };
  }
  if (!isChatReplyTurnItemId(command.turnItemId)) {
    return { ok: false, reason: `Turn item ${command.turnItemId} is not a valid Chat reply id.` };
  }
  if (command.turnItemId !== chatReplyTurnItemIdForMessageId(command.messageId)) {
    return { ok: false, reason: "Chat reply turn item id does not match message id." };
  }
  if (command.text.trim().length === 0 && command.attachments.length === 0) {
    return { ok: false, reason: "Chat reply requires non-empty text or at least one attachment." };
  }
  if (run === undefined || !isActiveChatRunStatus(run.status)) {
    return { ok: false, reason: `Run ${command.runId} is not active.` };
  }
  if (run.rootNodeId !== command.nodeId) {
    return { ok: false, reason: `Node ${command.nodeId} is not the root of run ${command.runId}.` };
  }
  if (input.existingMessage !== undefined || input.existingTurnItem !== undefined) {
    return { ok: false, reason: `Chat reply ${command.messageId} already exists.` };
  }
  const afterCheck = validateChatReplyAfter({
    threadId: command.threadId,
    after: command.after,
    userMessages: input.userMessages,
    excludedRunIds: input.excludedRunIds,
  });
  if (!afterCheck.ok) {
    return afterCheck;
  }

  const message: OrchestrationV2ConversationMessage = {
    createdBy: "agent",
    creationSource: "mcp",
    id: command.messageId,
    threadId: command.threadId,
    runId: command.runId,
    nodeId: command.nodeId,
    role: "assistant",
    text: command.text,
    attachments: command.attachments,
    streaming: false,
    createdAt: now,
    updatedAt: now,
  };
  const turnItem: Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }> = {
    id: command.turnItemId,
    threadId: command.threadId,
    runId: command.runId,
    nodeId: command.nodeId,
    providerThreadId: run.providerThreadId,
    providerTurnId: input.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "assistant_message",
    messageId: command.messageId,
    text: command.text,
    ...(command.attachments.length === 0 ? {} : { attachments: command.attachments }),
    streaming: false,
  };

  const acknowledgedMessageIds = new Set(
    visibleChatUserMessagesForReceipt(input.userMessages, input.excludedRunIds).map(
      (candidate) => candidate.id,
    ),
  );
  const acknowledgedSteerEvents: ReadonlyArray<ChatReplyPlannedEvent> =
    pendingAcknowledgedSteerTurnItems({
      runId: command.runId,
      acknowledgedMessageIds,
      runUserTurnItems: input.pendingSteerItems,
    }).map((item) => ({
      type: "turn-item.updated" as const,
      threadId: command.threadId,
      runId: command.runId,
      ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: {
        ...item,
        status: "completed" as const,
        completedAt: now,
        updatedAt: now,
      },
    }));

  return {
    ok: true,
    events: [
      ...acknowledgedSteerEvents,
      {
        type: "message.updated",
        threadId: command.threadId,
        runId: command.runId,
        nodeId: command.nodeId,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: message,
      },
      {
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: command.runId,
        nodeId: command.nodeId,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: turnItem,
      },
    ],
  };
}

function planChatReplyEdit(input: {
  readonly command: Extract<OrchestrationV2InternalCommand, { readonly type: "chat.reply.edit" }>;
  readonly thread: OrchestrationV2AppThread;
  readonly run: OrchestrationV2Run | undefined;
  readonly owningRun: OrchestrationV2Run | undefined;
  readonly existingMessage: OrchestrationV2ConversationMessage | undefined;
  readonly existingTurnItem: OrchestrationV2TurnItem | undefined;
  readonly userInput: ProjectionStore.ProjectionRecords<"messages" | "turnItems" | "runs">;
  readonly now: DateTime.Utc;
}): ChatReplyPlanResult {
  const { command, thread, run, owningRun, existingMessage, existingTurnItem, now } = input;
  if (thread.deletedAt !== null) {
    return { ok: false, reason: `Thread ${command.threadId} is deleted.` };
  }
  if (thread.archivedAt !== null) {
    return { ok: false, reason: `Thread ${command.threadId} is archived.` };
  }
  if (!isChatThread(thread)) {
    return { ok: false, reason: `Thread ${command.threadId} is not a Chat thread.` };
  }
  if (!isChatReplyMessageId(command.messageId)) {
    return { ok: false, reason: `Message ${command.messageId} is not a Chat reply.` };
  }
  if (command.text.trim().length === 0) {
    return { ok: false, reason: "Edited Chat reply text cannot be empty." };
  }
  if (run === undefined || !isActiveChatRunStatus(run.status)) {
    return { ok: false, reason: `Run ${command.runId} is not active.` };
  }
  if (
    existingMessage === undefined ||
    existingMessage.threadId !== command.threadId ||
    existingMessage.role !== "assistant" ||
    !isChatReplyMessageId(existingMessage.id)
  ) {
    return { ok: false, reason: `Chat reply ${command.messageId} was not found.` };
  }
  if (owningRun === undefined || owningRun.status === "rolled_back") {
    return {
      ok: false,
      reason: `Chat reply ${command.messageId} belongs to a rolled-back or missing run and cannot be edited.`,
    };
  }
  if (
    existingTurnItem === undefined ||
    existingTurnItem.threadId !== command.threadId ||
    existingTurnItem.type !== "assistant_message" ||
    existingTurnItem.messageId !== command.messageId ||
    !isChatReplyTurnItemId(existingTurnItem.id)
  ) {
    return { ok: false, reason: `Chat reply ${command.messageId} turn item was not found.` };
  }

  const edits = chatReplyEditWindow(input.userInput);
  if (!edits.canEdit(existingTurnItem.ordinal)) {
    return { ok: false, reason: edits.conflict(existingTurnItem.ordinal) };
  }

  const editedAt = DateTime.formatIso(now);
  const updatedMessage: OrchestrationV2ConversationMessage = {
    ...existingMessage,
    text: command.text,
    updatedAt: now,
    editedAt,
  };
  const updatedTurnItem: Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }> =
    {
      ...existingTurnItem,
      text: command.text,
      updatedAt: now,
      editedAt,
    };

  return {
    ok: true,
    events: [
      {
        type: "message.updated",
        threadId: command.threadId,
        ...(existingMessage.runId === null ? {} : { runId: existingMessage.runId }),
        ...(existingMessage.nodeId === null ? {} : { nodeId: existingMessage.nodeId }),
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: updatedMessage,
      },
      {
        type: "turn-item.updated",
        threadId: command.threadId,
        ...(existingTurnItem.runId === null ? {} : { runId: existingTurnItem.runId }),
        ...(existingTurnItem.nodeId === null ? {} : { nodeId: existingTurnItem.nodeId }),
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: updatedTurnItem,
      },
    ],
  };
}

type ChatReplyCommand = Extract<
  OrchestrationV2InternalCommand,
  { readonly type: "chat.reply.publish" | "chat.reply.edit" }
>;

const planChatReplyCommand = Effect.fn("chatMode.planChatReplyCommand")(function* (input: {
  readonly command: ChatReplyCommand;
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly providerTurnForRun: (
    projection: Pick<OrchestrationV2ThreadProjection, "providerTurns" | "attempts">,
    run: OrchestrationV2Run,
  ) => OrchestrationV2ProviderTurn | undefined;
}) {
  const { command, projectionStore } = input;
  const now = yield* DateTime.now;
  if (command.type === "chat.reply.publish") {
    const [
      projection,
      userMessagesProjection,
      pendingSteersProjection,
      excludedRunsProjection,
      existingTurnItem,
      ordinal,
    ] = yield* Effect.all([
      projectionStore.getThreadRecords(
        command.threadId,
        ["runs", "providerTurns", "attempts", "messages"],
        {
          runIds: [command.runId],
          messageIds: [command.messageId],
        },
      ),
      projectionStore.getThreadRecords(command.threadId, ["messages"], {
        messageRoles: ["user"],
      }),
      projectionStore.getThreadRecords(command.threadId, ["turnItems"], {
        turnItemRunIds: [command.runId],
        turnItemTypes: ["user_message"],
        turnItemStatuses: ["pending"],
      }),
      projectionStore.getThreadRecords(command.threadId, ["runs"], {
        runStatuses: ["rolled_back", "cancelled"],
      }),
      projectionStore.getTurnItem({
        threadId: command.threadId,
        itemId: command.turnItemId,
      }),
      projectionStore.getNextTurnItemOrdinal(command.threadId),
    ]);
    const run = projection.runs.find((candidate) => candidate.id === command.runId);
    return planChatReplyPublish({
      command,
      thread: projection.thread,
      run,
      providerTurnId:
        run === undefined ? null : (input.providerTurnForRun(projection, run)?.id ?? null),
      existingMessage: projection.messages.find((candidate) => candidate.id === command.messageId),
      existingTurnItem: existingTurnItem ?? undefined,
      userMessages: userMessagesProjection.messages,
      pendingSteerItems: pendingSteersProjection.turnItems,
      excludedRunIds: excludedChatReceiptRunIds(excludedRunsProjection.runs),
      ordinal,
      now,
    });
  }

  const turnItemId = chatReplyTurnItemIdForMessageId(command.messageId);
  const [projection, existingTurnItem, userInput] = yield* Effect.all([
    projectionStore.getThreadRecords(command.threadId, ["runs", "messages"], {
      runIds: [command.runId],
      messageIds: [command.messageId],
    }),
    projectionStore.getTurnItem({
      threadId: command.threadId,
      itemId: turnItemId,
    }),
    projectionStore.getThreadRecords(command.threadId, ...chatReplyEditRecords),
  ]);
  const run = projection.runs.find((candidate) => candidate.id === command.runId);
  const existingMessage = projection.messages.find(
    (candidate) => candidate.id === command.messageId,
  );
  let owningRun: OrchestrationV2Run | undefined;
  if (existingMessage !== undefined && existingMessage.runId !== null) {
    if (existingMessage.runId === command.runId) {
      owningRun = run;
    } else {
      const ownerProjection = yield* projectionStore.getThreadRecords(command.threadId, ["runs"], {
        runIds: [existingMessage.runId],
      });
      owningRun = ownerProjection.runs.find((candidate) => candidate.id === existingMessage.runId);
    }
  }
  return planChatReplyEdit({
    command,
    thread: projection.thread,
    run,
    owningRun,
    userInput,
    existingMessage,
    existingTurnItem: existingTurnItem ?? undefined,
    now,
  });
});

export const dispatchChatReplyCommand = Effect.fn("orchestrationV2.dispatch.chatReply")(function* <
  EProjection,
  ERejected,
  EEmit,
>(input: {
  readonly command: ChatReplyCommand;
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly providerTurnForRun: (
    projection: Pick<OrchestrationV2ThreadProjection, "providerTurns" | "attempts">,
    run: OrchestrationV2Run,
  ) => OrchestrationV2ProviderTurn | undefined;
  readonly emit: (event: ChatReplyPlannedEvent) => Effect.Effect<unknown, EEmit>;
  readonly onProjectionError: (cause: unknown) => EProjection;
  readonly onRejected: (cause: string) => ERejected;
}) {
  if (input.command.expectedProviderSessionId !== undefined) {
    const mcpSessions = yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions);
    const activeSession = Option.isSome(mcpSessions)
      ? yield* mcpSessions.value.read(input.command.threadId)
      : undefined;
    if (
      activeSession === undefined ||
      activeSession.providerSessionId !== input.command.expectedProviderSessionId
    ) {
      return yield* Effect.fail(
        input.onRejected("This MCP provider session is no longer active for this thread."),
      );
    }
  }
  const planned = yield* planChatReplyCommand({
    command: input.command,
    projectionStore: input.projectionStore,
    providerTurnForRun: input.providerTurnForRun,
  }).pipe(Effect.mapError(input.onProjectionError));
  if (!planned.ok) {
    return yield* Effect.fail(input.onRejected(planned.reason));
  }
  for (const event of planned.events) {
    yield* input.emit(event);
  }
});
