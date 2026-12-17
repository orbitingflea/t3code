import {
  CHAT_REPLY_EDIT_TOOL_NAME,
  CHAT_REPLY_MAX_PATHS,
  CHAT_REPLY_MAX_TEXT_LENGTH,
  CHAT_REPLY_MESSAGE_ID_PREFIX,
  CHAT_REPLY_TOOL_NAME,
  chatReplyTurnItemIdForMessageId,
  CommandId,
  isChatReplyMessageId,
  isChatReplyTurnItemId,
  isChatThread,
  MessageId,
  OrchestratorMcpClientRequestId,
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
  type ThreadId,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ServerConfig from "../../config.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { dispatchFailure, unavailable } from "../../mcp/threadAccess.ts";
import * as AttachmentClaims from "../../orchestration-v2/AttachmentClaims.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import type { OrchestratorV2Error } from "../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { dispatchWasNotAccepted } from "../../orchestration-v2/ThreadMessageIntake.ts";
import * as OrchestrationCommandReceipts from "../../persistence/OrchestrationCommandReceipts.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ChatMcpAccess from "./ChatMcpAccess.ts";
import {
  ingestChatReplyAttachments,
  releaseUnusedChatReplyAttachments,
} from "./ChatReplyAttachments.ts";
import {
  CHAT_REPLY_DISPATCH_ERROR_MAX_CHARS,
  chatReplyEditWindow,
  chatReplyEditRecords,
} from "./ChatReplyReceipt.ts";
import { findRepostedReply, mayBeRepost } from "./ChatReplyRepost.ts";

const RECENT_VISIBLE_MESSAGES = 12;
const LATEST_REPLY_PAGE_SIZE = 20;

const ChatReplyTool = Tool.make(CHAT_REPLY_TOOL_NAME, {
  description:
    "Send a visible reply in this Chat thread (pass `after` plus text, workspace or /tmp paths, or both). Use chat_reply_edit to correct or update a sent reply.",
  parameters: Schema.Struct({
    after: TrimmedNonEmptyString.annotate({
      description:
        'Latest user message receipt id from `[t3_chat_msg_id:<id>]`, or `"none"` if no user messages exist.',
    }),
    text: Schema.optional(
      Schema.String.check(Schema.isMaxLength(CHAT_REPLY_MAX_TEXT_LENGTH)).annotate({
        description: "Markdown reply text.",
      }),
    ),
    paths: Schema.optional(
      Schema.Array(TrimmedNonEmptyString)
        .check(Schema.isMinLength(1), Schema.isMaxLength(CHAT_REPLY_MAX_PATHS))
        .annotate({
          description: "Local file paths (inside the thread workspace or /tmp) to attach.",
        }),
    ),
    forceNoEdit: Schema.optional(
      Schema.Boolean.annotate({
        description: "Send a new reply even when it closely repeats a recent reply.",
      }),
    ),
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  }),
  success: Schema.Struct({
    ok: Schema.Literal(true),
    id: MessageId,
    message: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProjectService.ProjectService,
    ServerConfig.ServerConfig,
    FileSystem.FileSystem,
    Path.Path,
    Digest.Digest,
    SecureRandom.SecureRandom,
    DocumentText.DocumentText,
  ],
})
  .annotate(Tool.Title, "Send a chat reply")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, ChatMcpAccess.chatThreadsOnly)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

const ChatReplyEditTool = Tool.make(CHAT_REPLY_EDIT_TOOL_NAME, {
  description: "Edit a sent Chat reply in place. Keeps existing attachments unchanged.",
  parameters: Schema.Struct({
    id: Schema.optional(
      MessageId.annotate({
        description: "Id returned by chat_reply. Omit to edit your latest reply.",
      }),
    ),
    text: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(CHAT_REPLY_MAX_TEXT_LENGTH),
    ).annotate({ description: "Replacement Markdown text." }),
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  }),
  success: Schema.Struct({
    ok: Schema.Literal(true),
    id: MessageId,
    message: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Edit a chat reply")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, ChatMcpAccess.chatThreadsOnly)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

export const ChatReplyToolkit = Toolkit.make(ChatReplyTool, ChatReplyEditTool);

function stablePart(value: string): string {
  return encodeURIComponent(value);
}

function stableCommandId(input: {
  readonly scope: McpInvocationContext.McpInvocationScope;
  readonly operation: string;
  readonly requestKey: string;
}): CommandId {
  return CommandId.make(
    [
      "command",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.operation),
      stablePart(input.requestKey),
    ].join(":"),
  );
}

const deterministicReplyKey = Effect.fn("ChatReplyTools.deterministicReplyKey")(function* (
  threadId: ThreadId,
  requestNamespace: string,
  clientRequestId: string,
) {
  const digest = yield* Digest.Digest;
  const payload = [threadId, requestNamespace, clientRequestId].map(stablePart).join(":");
  const bytes = yield* digest
    .digest(Digest.sha256, new TextEncoder().encode(payload))
    .pipe(Effect.orDie);
  return Hex.encode(bytes).slice(0, 24);
});

const readThreadReceipt = Effect.fn("ChatReplyTools.readThreadReceipt")(function* (
  commandId: CommandId,
) {
  const receipts = yield* Effect.serviceOption(CommandReceiptStore.CommandReceiptStoreV2);
  if (Option.isSome(receipts)) {
    return yield* receipts.value
      .getByCommandId(commandId)
      .pipe(Effect.map(Option.map((receipt) => ({ status: receipt.status }))));
  }
  const repository = yield* Effect.serviceOption(
    OrchestrationCommandReceipts.OrchestrationCommandReceiptRepository,
  );
  if (Option.isSome(repository)) {
    return yield* repository.value
      .getByCommandId({ commandId })
      .pipe(
        Effect.map((found) =>
          Option.filter(found, (receipt) => receipt.aggregateKind === "thread").pipe(
            Option.map((receipt) => ({ status: receipt.status })),
          ),
        ),
      );
  }
  return yield* Effect.fail("CommandReceiptStore is unavailable.");
});

function chatReplyDispatchFailure(
  error:
    | OrchestratorV2Error
    | ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
): OrchestratorMcpFailure {
  if (
    error._tag === "OrchestratorCommandRejectedError" &&
    typeof error.cause === "string" &&
    error.cause.length > 0
  ) {
    return new OrchestratorMcpFailure({
      code: "invalid_request",
      message: Array.from(error.cause).slice(0, CHAT_REPLY_DISPATCH_ERROR_MAX_CHARS).join(""),
    });
  }
  if (error._tag === "OrchestratorCommandPreviouslyRejectedError") {
    return new OrchestratorMcpFailure({
      code: "invalid_request",
      message: Array.from(error.detail).slice(0, CHAT_REPLY_DISPATCH_ERROR_MAX_CHARS).join(""),
    });
  }
  return dispatchFailure(error);
}

export const refuseSendToUserInChatThread = Effect.fn(
  "ChatReplyTools.refuseSendToUserInChatThread",
)(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread !== undefined && scope.chatThread === true) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Use `chat_reply` in Chat threads instead of `send_to_user`.",
    });
  }
});

const resolveActiveChatRun = Effect.fn("ChatReplyTools.resolveActiveChatRun")(function* (
  operation: string,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadScope = yield* McpInvocationContext.requireThreadScope(scope, operation);
  const threadId = threadScope.thread.threadId;

  const mcpSessions = yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions);
  if (Option.isSome(mcpSessions)) {
    const activeSession = yield* mcpSessions.value.read(threadId);
    if (
      activeSession === undefined ||
      activeSession.providerSessionId !== threadScope.thread.providerSessionId
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "parent_not_active",
        message: "This MCP provider session is no longer active for this thread.",
      });
    }
  }

  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projection = yield* threads
    .getThreadRecords(threadId, ["runs"], {
      runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
    })
    .pipe(Effect.mapError(unavailable));
  if (!isChatThread(projection.thread)) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `\`${operation}\` is only available in Chat threads.`,
    });
  }
  if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null) {
    return yield* new OrchestratorMcpFailure({
      code: "parent_not_active",
      message: "The calling thread is no longer active.",
    });
  }
  const run = ThreadManagementService.latestActiveRun(projection);
  if (
    run === undefined ||
    run.rootNodeId === null ||
    run.providerInstanceId !== threadScope.thread.providerInstanceId
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "parent_not_active",
      message: `\`${operation}\` requires an active run owned by this MCP provider session.`,
    });
  }
  return {
    scope: threadScope,
    threads,
    thread: projection.thread,
    run,
    nodeId: run.rootNodeId,
  } as const;
});

type TimelinePageReader = Pick<
  ThreadManagementService.ThreadManagementService["Service"],
  "getTimelinePage"
>;

function extractLocalOwnReply(
  row: {
    readonly sourceThreadId: ThreadId;
    readonly item: {
      readonly type: string;
      readonly ordinal: number;
      readonly id: string;
      readonly messageId?: MessageId;
      readonly text?: string;
    };
  },
  threadId: ThreadId,
) {
  if (
    row.sourceThreadId !== threadId ||
    row.item.type !== "assistant_message" ||
    !isChatReplyTurnItemId(row.item.id) ||
    row.item.messageId === undefined ||
    !isChatReplyMessageId(row.item.messageId)
  ) {
    return undefined;
  }
  return { id: row.item.messageId, text: row.item.text ?? "", ordinal: row.item.ordinal };
}

/** Return the caller's own local replies among the newest visible messages, newest first. */
const recentOwnReplies = Effect.fn("ChatReplyTools.recentOwnReplies")(function* (
  threads: ThreadManagementService.ThreadManagementService["Service"],
  threadId: ThreadId,
) {
  const page = yield* threads.getTimelinePage(threadId, {
    view: "messages",
    beforePosition: Number.POSITIVE_INFINITY,
    limit: RECENT_VISIBLE_MESSAGES,
  });
  const replies = [];
  for (let i = page.items.length - 1; i >= 0; i -= 1) {
    const reply = extractLocalOwnReply(page.items[i]!, threadId);
    if (reply !== undefined) replies.push(reply);
  }
  if (replies.length === 0) return replies;
  const userInput = yield* threads.getThreadRecords(threadId, ...chatReplyEditRecords);
  const edits = chatReplyEditWindow(userInput);
  return replies.filter((reply) => edits.canEdit(reply.ordinal));
});

/** Page backward through visible messages to find the thread's newest local editable Chat reply. */
const findLatestOwnReply = Effect.fn("ChatReplyTools.findLatestOwnReply")(function* (
  threads: TimelinePageReader,
  threadId: ThreadId,
) {
  let beforePosition = Number.POSITIVE_INFINITY;
  while (true) {
    const page = yield* threads
      .getTimelinePage(threadId, {
        view: "messages",
        beforePosition,
        limit: LATEST_REPLY_PAGE_SIZE,
      })
      .pipe(Effect.mapError(unavailable));
    for (let i = page.items.length - 1; i >= 0; i -= 1) {
      const reply = extractLocalOwnReply(page.items[i]!, threadId);
      if (reply !== undefined) return reply.id;
    }
    if (!page.hasEarlier || page.items.length === 0) return undefined;
    const nextBefore = page.items[0]!.position;
    if (nextBefore >= beforePosition) return undefined;
    beforePosition = nextBefore;
  }
});

const handlers = {
  [CHAT_REPLY_TOOL_NAME]: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const text = input.text ?? "";
      const paths = input.paths ?? [];
      if (text.trim().length === 0 && paths.length === 0) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Provide non-empty `text` or at least one file in `paths`.",
        });
      }

      const { scope, threads, thread, run, nodeId } =
        yield* resolveActiveChatRun(CHAT_REPLY_TOOL_NAME);
      const random = yield* SecureRandom.SecureRandom;
      const requestKey = input.clientRequestId ?? (yield* random.uuidV4());
      const commandId = stableCommandId({
        scope,
        operation: "chat-reply-publish",
        requestKey:
          input.clientRequestId === undefined
            ? requestKey
            : `${requestKey}:${stablePart(input.after)}`,
      });
      const replyKey =
        input.clientRequestId === undefined
          ? requestKey
          : yield* deterministicReplyKey(thread.id, scope.requestNamespace, input.clientRequestId);
      const messageId = MessageId.make(`${CHAT_REPLY_MESSAGE_ID_PREFIX}${replyKey}`);
      const turnItemId = chatReplyTurnItemIdForMessageId(messageId);

      // Editing cannot add files, so a reply with files always goes out as sent.
      if (input.forceNoEdit !== true && paths.length === 0 && mayBeRepost(text)) {
        const recent = yield* recentOwnReplies(threads, thread.id).pipe(
          Effect.mapError(unavailable),
        );
        const reposted = findRepostedReply(
          text,
          recent.filter((reply) => reply.id !== messageId),
        );
        if (reposted !== undefined) {
          const isLatest = reposted.id === recent[0]?.id;
          const editHint = isLatest
            ? `Call \`chat_reply_edit\` (omit \`id\` or pass \`id: "${reposted.id}"\`)`
            : `Call \`chat_reply_edit\` with \`id: "${reposted.id}"\``;
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Not sent. This closely repeats your reply \`${reposted.id}\`. ${editHint} to update it in place. Pass \`forceNoEdit: true\` to send as a new message anyway.`,
          });
        }
      }

      const replayingWithPaths =
        paths.length > 0 && input.clientRequestId !== undefined
          ? yield* readThreadReceipt(commandId).pipe(
              Effect.map(Option.isSome),
              Effect.mapError(unavailable),
            )
          : false;

      let workspaceRoot: string | undefined;
      if (paths.length > 0 && !replayingWithPaths) {
        if (thread.worktreePath !== null) {
          workspaceRoot = thread.worktreePath;
        } else {
          const projects = yield* ProjectService.ProjectService;
          const project = yield* projects
            .getById(thread.projectId)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          workspaceRoot = Option.getOrUndefined(
            Option.map(project, (record) => record.workspaceRoot),
          );
        }
      }

      const ingested =
        paths.length === 0 || replayingWithPaths
          ? { attachments: [], writtenPaths: [] }
          : yield* ingestChatReplyAttachments({
              threadId: thread.id,
              workspaceRoot,
              paths,
            }).pipe(
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message: error.message,
                  }),
              ),
            );

      const dispatched = yield* threads
        .dispatch({
          type: "chat.reply.publish",
          commandId,
          threadId: thread.id,
          runId: run.id,
          nodeId,
          messageId,
          turnItemId,
          after: input.after,
          text,
          attachments: ingested.attachments,
          expectedProviderSessionId: scope.thread.providerSessionId,
        })
        .pipe(
          Effect.tap((result) =>
            releaseUnusedChatReplyAttachments(
              ingested.writtenPaths,
              result.storedEvents.flatMap(({ event }) =>
                event.type === "message.updated" ? event.payload.attachments : [],
              ),
            ),
          ),
          Effect.tapError((error) =>
            dispatchWasNotAccepted(error)
              ? AttachmentClaims.releaseClaimedAttachments(ingested.writtenPaths)
              : Effect.void,
          ),
          Effect.onInterrupt(() =>
            ingested.writtenPaths.length === 0
              ? Effect.void
              : readThreadReceipt(commandId).pipe(
                  Effect.map(
                    (receipt) => Option.isSome(receipt) && receipt.value.status === "accepted",
                  ),
                  Effect.orElseSucceed(() => true),
                  Effect.flatMap((committed) =>
                    committed
                      ? Effect.void
                      : AttachmentClaims.releaseClaimedAttachments(ingested.writtenPaths),
                  ),
                ),
          ),
          Effect.mapError(chatReplyDispatchFailure),
        );

      const messageUpdated = dispatched.storedEvents.find(
        ({ event }) => event.type === "message.updated",
      )?.event;
      const committedMessageId =
        messageUpdated?.type === "message.updated" ? messageUpdated.payload.id : messageId;

      return {
        ok: true as const,
        id: committedMessageId,
        message: "Reply sent to the user.",
      };
    }),
  ),
  [CHAT_REPLY_EDIT_TOOL_NAME]: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      if (input.id !== undefined && !isChatReplyMessageId(input.id)) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Message \`${input.id}\` is not a Chat reply id.`,
        });
      }
      if (input.text.trim().length === 0) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Replacement text cannot be empty.",
        });
      }

      const { scope, threads, thread, run } =
        yield* resolveActiveChatRun(CHAT_REPLY_EDIT_TOOL_NAME);
      const messageId = input.id ?? (yield* findLatestOwnReply(threads, thread.id));
      if (messageId === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "No editable Chat reply was found in this thread. Pass a reply `id` or send a new message with `chat_reply`.",
        });
      }
      const random = yield* SecureRandom.SecureRandom;
      const requestKey = input.clientRequestId ?? (yield* random.uuidV4());
      const commandId = stableCommandId({
        scope,
        operation: "chat-reply-edit",
        requestKey: `${input.id ?? "latest"}:${requestKey}`,
      });

      const dispatched = yield* threads
        .dispatch({
          type: "chat.reply.edit",
          commandId,
          threadId: thread.id,
          runId: run.id,
          messageId,
          text: input.text,
          expectedProviderSessionId: scope.thread.providerSessionId,
        })
        .pipe(Effect.mapError(chatReplyDispatchFailure));

      const messageUpdated = dispatched.storedEvents.find(
        ({ event }) => event.type === "message.updated",
      )?.event;
      const committedMessageId =
        messageUpdated?.type === "message.updated" ? messageUpdated.payload.id : messageId;

      return {
        ok: true as const,
        id: committedMessageId,
        message: "Chat reply updated.",
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof ChatReplyToolkit.tools>;

export const layerHandlers = McpToolAccess.toLayer(ChatReplyToolkit, handlers);
