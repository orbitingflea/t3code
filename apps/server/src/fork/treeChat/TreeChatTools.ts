import {
  NonNegativeInt,
  OrchestratorMcpClientRequestId,
  OrchestratorMcpFailure,
  ThreadId,
  TREE_CHAT_DELETE_TOOL_NAME,
  TREE_CHAT_EDIT_TOOL_NAME,
  TREE_CHAT_MAX_QUOTE_LENGTH,
  TREE_CHAT_MAX_TEXT_LENGTH,
  TREE_CHAT_REACT_TOOL_NAME,
  TREE_CHAT_READ_TOOL_NAME,
  TREE_CHAT_REPLY_TOOL_NAME,
  TreeChatCompactionBoundary,
  TreeChatNode,
  TreeChatReaction,
  TreeChatReactionEmoji,
  TreeNodeId,
  TreeNodeRole,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { isTreeChatPanelEnvEnabled } from "./treeChatCapability.ts";
import { treeChatThreadsOnly } from "./TreeChatMcpAccess.ts";
import * as TreeChatService from "./TreeChatService.ts";

const TreeChatReplyTool = Tool.make(TREE_CHAT_REPLY_TOOL_NAME, {
  description:
    "Add an assistant card to this thread's right-panel Tree Chat canvas (root card when parentId/parentIds are omitted, or child of one or more parent cards). Call multiple times in a turn to create sibling or chained cards.",
  parameters: Schema.Struct({
    text: TrimmedNonEmptyString.check(Schema.isMaxLength(TREE_CHAT_MAX_TEXT_LENGTH)).annotate({
      description:
        "Markdown text for the Tree Chat card. Supports local images (![alt](/abs/path.png)), clickable file links, ```diff fences, ```mermaid diagrams, and interactive ```tree-chart JSON blocks (bar-chart, line-chart, grouped-bar, architecture, code-diff, metric-compare).",
    }),
    parentId: Schema.optional(
      TreeNodeId.annotate({
        description: "Parent card id to reply under. Omit for a root card or when using parentIds.",
      }),
    ),
    parentIds: Schema.optional(
      Schema.Array(TreeNodeId).annotate({
        description: "One or more parent card ids (for branching or multi-parent merge cards).",
      }),
    ),
    quote: Schema.optional(
      Schema.String.check(Schema.isMaxLength(TREE_CHAT_MAX_QUOTE_LENGTH)).annotate({
        description: "Optional quoted excerpt from a parent card.",
      }),
    ),
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  }),
  success: Schema.Struct({
    ok: Schema.Literal(true),
    id: TreeNodeId,
    parents: Schema.Array(TreeNodeId),
    seq: NonNegativeInt,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Reply on Tree Chat canvas")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, treeChatThreadsOnly);

const TreeChatReadTool = Tool.make(TREE_CHAT_READ_TOOL_NAME, {
  description:
    "Read cards and compaction boundaries from this thread's right-panel Tree Chat canvas. Pass nodeId to focus on one card, its ancestors, and its direct children.",
  parameters: Schema.Struct({
    nodeId: Schema.optional(
      TreeNodeId.annotate({
        description: "Optional card id to return along with its ancestor path and direct children.",
      }),
    ),
    afterSeq: Schema.optional(
      NonNegativeInt.annotate({
        description: "Return only cards with seq greater than this value.",
      }),
    ),
  }),
  success: Schema.Struct({
    ok: Schema.Literal(true),
    threadId: ThreadId,
    latestSeq: NonNegativeInt,
    nodes: Schema.Array(TreeChatNode),
    compactions: Schema.Array(TreeChatCompactionBoundary),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Read Tree Chat canvas")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, treeChatThreadsOnly);

const TreeChatReactTool = Tool.make(TREE_CHAT_REACT_TOOL_NAME, {
  description:
    "Add or remove a basic emoji reaction on a Tree Chat card in this thread. Use this for simple acknowledgments or agreement instead of posting a new card.",
  parameters: Schema.Struct({
    nodeId: TreeNodeId.annotate({
      description: "Card id to react to.",
    }),
    emoji: TreeChatReactionEmoji.annotate({
      description: "Basic emoji reaction.",
    }),
    active: Schema.optional(
      Schema.Boolean.annotate({
        description: "Set true to add (default) or false to remove the assistant reaction.",
      }),
    ),
  }),
  success: Schema.Struct({
    ok: Schema.Literal(true),
    id: TreeNodeId,
    reactions: Schema.Array(TreeChatReaction),
    seq: NonNegativeInt,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "React to Tree Chat card")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, treeChatThreadsOnly);

const TreeChatEditTool = Tool.make(TREE_CHAT_EDIT_TOOL_NAME, {
  description:
    "Edit any card (assistant or user) on this thread's Tree Chat canvas in place: update its text, set or clear its quote, or change parent links via parentIds (full replacement, including [] for a root card), addParentIds, or removeParentIds.",
  parameters: Schema.Struct({
    nodeId: TreeNodeId.annotate({
      description: "Card id (assistant or user) to update in place.",
    }),
    text: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(TREE_CHAT_MAX_TEXT_LENGTH)).annotate({
        description:
          "Replacement Markdown text for the card. Supports local images, clickable file links, ```diff fences, ```mermaid diagrams, and interactive ```tree-chart JSON blocks.",
      }),
    ),
    quote: Schema.optional(
      Schema.NullOr(Schema.String.check(Schema.isMaxLength(TREE_CHAT_MAX_QUOTE_LENGTH))).annotate({
        description: "Replacement quoted excerpt. Pass an empty string or null to clear the quote.",
      }),
    ),
    parentIds: Schema.optional(
      Schema.Array(TreeNodeId).annotate({
        description:
          "Replace the card's full parent list (pass [] to make it a root card). Cannot be combined with addParentIds or removeParentIds.",
      }),
    ),
    addParentIds: Schema.optional(
      Schema.Array(TreeNodeId).check(Schema.isMinLength(1)).annotate({
        description: "Additional parent card ids to link into this card without creating cycles.",
      }),
    ),
    removeParentIds: Schema.optional(
      Schema.Array(TreeNodeId).check(Schema.isMinLength(1)).annotate({
        description: "Parent card ids to unlink from this card.",
      }),
    ),
  }),
  success: Schema.Struct({
    ok: Schema.Literal(true),
    id: TreeNodeId,
    role: TreeNodeRole,
    parents: Schema.Array(TreeNodeId),
    quote: Schema.NullOr(Schema.String),
    seq: NonNegativeInt,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Edit Tree Chat card")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, treeChatThreadsOnly);

const TreeChatDeleteTool = Tool.make(TREE_CHAT_DELETE_TOOL_NAME, {
  description:
    "Delete one or more cards (assistant or user) from this thread's Tree Chat canvas. By default, removes only the target card(s) and splices surviving children to their nearest surviving ancestor parents. Set cascade: true to also delete descendants whose parents are all deleted while preserving shared merge cards that keep an outside parent.",
  parameters: Schema.Struct({
    nodeId: Schema.optional(
      TreeNodeId.annotate({
        description: "Single card id to delete. Omit when using nodeIds.",
      }),
    ),
    nodeIds: Schema.optional(
      Schema.Array(TreeNodeId).check(Schema.isMinLength(1)).annotate({
        description: "One or more card ids to delete in one atomic operation.",
      }),
    ),
    cascade: Schema.optional(
      Schema.Boolean.annotate({
        description:
          "Set true to also delete descendants whose parents are all deleted (shared merge cards with surviving parents are kept). Defaults to false (splice surviving children to surviving ancestors).",
      }),
    ),
  }),
  success: Schema.Struct({
    ok: Schema.Literal(true),
    deletedIds: Schema.Array(TreeNodeId),
    updatedNodes: Schema.Array(
      Schema.Struct({
        id: TreeNodeId,
        parents: Schema.Array(TreeNodeId),
      }),
    ),
    latestSeq: NonNegativeInt,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Delete Tree Chat cards")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, treeChatThreadsOnly);

export const TreeChatToolkit = Toolkit.make(
  TreeChatReplyTool,
  TreeChatReadTool,
  TreeChatReactTool,
  TreeChatEditTool,
  TreeChatDeleteTool,
);

function collectUniqueIds(
  single: TreeNodeId | undefined,
  many: ReadonlyArray<TreeNodeId> | undefined,
): ReadonlyArray<TreeNodeId> {
  const ordered: Array<TreeNodeId> = [];
  const seen = new Set<TreeNodeId>();
  const add = (id: TreeNodeId) => {
    if (!seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  };
  if (single !== undefined) add(single);
  for (const id of many ?? []) add(id);
  return ordered;
}

function selectNeighborhood(
  nodes: ReadonlyArray<TreeChatNode>,
  focusId: TreeNodeId,
): ReadonlyArray<TreeChatNode> {
  const byId = new Map(nodes.map((node) => [node.id, node] as const));
  if (!byId.has(focusId)) return [];
  const included = new Set<TreeNodeId>([focusId]);
  const stack: Array<TreeNodeId> = [focusId];
  while (stack.length > 0) {
    const currentId = stack.pop()!;
    const current = byId.get(currentId);
    if (current === undefined) continue;
    for (const parentId of current.parents) {
      if (!included.has(parentId) && byId.has(parentId)) {
        included.add(parentId);
        stack.push(parentId);
      }
    }
  }
  for (const node of nodes) {
    if (node.parents.includes(focusId)) {
      included.add(node.id);
    }
  }
  return nodes.filter((node) => included.has(node.id));
}

const resolveActiveRunId = Effect.fn("TreeChatTools.resolveActiveRunId")(function* (
  threadId: ThreadId,
) {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const records = yield* threadManagement
    .getThreadRecords(threadId, ["runs"])
    .pipe(Effect.orElseSucceed(() => null));
  if (records === null) return null;
  const active = records.runs
    .filter(
      (run) =>
        run.status === "preparing" ||
        run.status === "starting" ||
        run.status === "running" ||
        run.status === "waiting",
    )
    .toSorted((left, right) => right.ordinal - left.ordinal)[0];
  return active?.id ?? null;
});

function mapTreeChatError(error: { readonly code: string; readonly message: string }) {
  return new OrchestratorMcpFailure({
    code:
      error.code === "not_found" || error.code === "invalid_request"
        ? "invalid_request"
        : error.code === "disabled"
          ? "capability_denied"
          : "orchestration_error",
    message: error.message,
  });
}

const requireCallingThread = Effect.fn("TreeChatTools.requireCallingThread")(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Tree Chat tools require a thread caller.",
    });
  }
  return scope.thread;
});

export const layerHandlers = McpToolAccess.toLayer(
  TreeChatToolkit,
  Effect.gen(function* () {
    const treeChat = yield* TreeChatService.orUnavailable;
    return {
      [TREE_CHAT_REPLY_TOOL_NAME]: McpToolAccess.actsAsCaller((params) =>
        Effect.gen(function* () {
          if (!isTreeChatPanelEnvEnabled()) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: "Tree Chat panel is disabled on this server.",
            });
          }
          const callerThread = yield* requireCallingThread();
          const sourceRunId = yield* resolveActiveRunId(callerThread.threadId);
          const parentIds = collectUniqueIds(params.parentId, params.parentIds);
          const created = yield* treeChat
            .postAssistantNode({
              threadId: callerThread.threadId,
              parentIds,
              text: params.text,
              quote: params.quote ?? null,
              sourceRunId,
              clientRequestId: params.clientRequestId ?? null,
            })
            .pipe(Effect.mapError(mapTreeChatError));
          return {
            ok: true as const,
            id: created.node.id,
            parents: created.node.parents,
            seq: created.node.seq,
          };
        }),
      ),
      [TREE_CHAT_READ_TOOL_NAME]: McpToolAccess.readsAsCaller((params) =>
        Effect.gen(function* () {
          if (!isTreeChatPanelEnvEnabled()) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: "Tree Chat panel is disabled on this server.",
            });
          }
          const callerThread = yield* requireCallingThread();
          const snapshot = yield* treeChat
            .getTree(
              callerThread.threadId,
              params.nodeId === undefined ? { afterSeq: params.afterSeq } : undefined,
            )
            .pipe(Effect.mapError(mapTreeChatError));
          if (params.nodeId !== undefined) {
            const subset = selectNeighborhood(snapshot.nodes, params.nodeId);
            if (subset.length === 0) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: `Tree Chat card ${params.nodeId} was not found.`,
              });
            }
            return {
              ok: true as const,
              threadId: snapshot.threadId,
              latestSeq: snapshot.latestSeq,
              nodes: subset,
              compactions: snapshot.compactions,
            };
          }
          return {
            ok: true as const,
            threadId: snapshot.threadId,
            latestSeq: snapshot.latestSeq,
            nodes: snapshot.nodes,
            compactions: snapshot.compactions,
          };
        }),
      ),
      [TREE_CHAT_REACT_TOOL_NAME]: McpToolAccess.actsAsCaller((params) =>
        Effect.gen(function* () {
          if (!isTreeChatPanelEnvEnabled()) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: "Tree Chat panel is disabled on this server.",
            });
          }
          const callerThread = yield* requireCallingThread();
          const updated = yield* treeChat
            .setReaction({
              threadId: callerThread.threadId,
              nodeId: params.nodeId,
              actor: "assistant",
              emoji: params.emoji,
              active: params.active ?? true,
            })
            .pipe(Effect.mapError(mapTreeChatError));
          return {
            ok: true as const,
            id: updated.node.id,
            reactions: updated.node.reactions,
            seq: updated.node.seq,
          };
        }),
      ),
      [TREE_CHAT_EDIT_TOOL_NAME]: McpToolAccess.actsAsCaller((params) =>
        Effect.gen(function* () {
          if (!isTreeChatPanelEnvEnabled()) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: "Tree Chat panel is disabled on this server.",
            });
          }
          const callerThread = yield* requireCallingThread();
          const updated = yield* treeChat
            .editNode({
              threadId: callerThread.threadId,
              nodeId: params.nodeId,
              text: params.text,
              quote: params.quote,
              parentIds: params.parentIds,
              addParentIds: params.addParentIds,
              removeParentIds: params.removeParentIds,
            })
            .pipe(Effect.mapError(mapTreeChatError));
          return {
            ok: true as const,
            id: updated.node.id,
            role: updated.node.role,
            parents: updated.node.parents,
            quote: updated.node.quote,
            seq: updated.node.seq,
          };
        }),
      ),
      [TREE_CHAT_DELETE_TOOL_NAME]: McpToolAccess.actsAsCaller((params) =>
        Effect.gen(function* () {
          if (!isTreeChatPanelEnvEnabled()) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: "Tree Chat panel is disabled on this server.",
            });
          }
          const callerThread = yield* requireCallingThread();
          const targetIds = collectUniqueIds(params.nodeId, params.nodeIds);
          if (targetIds.length === 0) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Provide nodeId, nodeIds, or both.",
            });
          }
          const deleted = yield* treeChat
            .deleteNodes({
              threadId: callerThread.threadId,
              nodeIds: targetIds,
              cascade: params.cascade,
            })
            .pipe(Effect.mapError(mapTreeChatError));
          return {
            ok: true as const,
            deletedIds: deleted.deletedIds,
            updatedNodes: deleted.updatedNodes.map((node) => ({
              id: node.id,
              parents: node.parents,
            })),
            latestSeq: deleted.latestSeq,
          };
        }),
      ),
    };
  }),
);
