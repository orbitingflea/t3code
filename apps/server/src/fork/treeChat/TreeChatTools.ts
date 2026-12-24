import { getTreeNodeConsolidatedById } from "@t3tools/contracts/fork/treeChatTopology";
import { NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpClientRequestId,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import {
  TREE_CHAT_CONSOLIDATE_TOOL_NAME,
  TREE_CHAT_DELETE_TOOL_NAME,
  TREE_CHAT_EDIT_TOOL_NAME,
  TREE_CHAT_EXPAND_TOOL_NAME,
  TREE_CHAT_EXPORT_TOOL_NAME,
  TREE_CHAT_MAX_QUOTE_LENGTH,
  TREE_CHAT_MAX_TEXT_LENGTH,
  TREE_CHAT_OUTLINE_TOOL_NAME,
  TREE_CHAT_REACT_TOOL_NAME,
  TREE_CHAT_READ_TOOL_NAME,
  TREE_CHAT_REPLY_TOOL_NAME,
  TreeChatCompactionBoundary,
  TreeChatDoneOverride,
  TreeChatNode,
  TreeChatReaction,
  TreeChatReactionEmoji,
  TreeChatViewportState,
  TreeNodeId,
  TreeNodeRole,
} from "@t3tools/contracts/fork/treeChat";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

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

const TREE_CHAT_DEPS = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
];

const TreeChatOutlineNodeSchema = Schema.Struct({
  id: TreeNodeId,
  parentId: Schema.NullOr(TreeNodeId),
  extraParentIds: Schema.Array(TreeNodeId),
  depth: NonNegativeInt,
  siblingIndex: NonNegativeInt,
  siblingCount: NonNegativeInt,
  role: TreeNodeRole,
  title: Schema.String,
  done: Schema.Boolean,
  doneOverride: Schema.NullOr(TreeChatDoneOverride),
  reactions: Schema.Array(Schema.String),
  consolidatedCount: NonNegativeInt,
  focused: Schema.Boolean,
  inViewport: Schema.Boolean,
});

const TreeChatOutlineTool = Tool.make(TREE_CHAT_OUTLINE_TOOL_NAME, {
  description:
    "On-demand spatial map of this thread's Tree Chat: strict left-to-right visible outline matching screen order (no numeric coordinates), done/consolidation status, plus current viewport visibility and focused card.",
  parameters: Schema.Struct({
    branchRootId: Schema.optional(
      TreeNodeId.annotate({ description: "Optional visible root card id." }),
    ),
    viewportOnly: Schema.optional(
      Schema.Boolean.annotate({
        description: "Return only viewport visibility, focused card, and counts.",
      }),
    ),
  }),
  success: Schema.Struct({
    ok: Schema.Literal(true),
    threadId: ThreadId,
    latestSeq: NonNegativeInt,
    visibleCardCount: NonNegativeInt,
    totalCardCount: NonNegativeInt,
    undoneCount: NonNegativeInt,
    consolidatedCount: NonNegativeInt,
    viewport: Schema.NullOr(TreeChatViewportState),
    nodes: Schema.Array(TreeChatOutlineNodeSchema),
    outlineMarkdown: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: TREE_CHAT_DEPS,
})
  .annotate(Tool.Title, "Read Tree Chat spatial outline and viewport")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, treeChatThreadsOnly);

const TreeChatConsolidateTool = Tool.make(TREE_CHAT_CONSOLIDATE_TOOL_NAME, {
  description:
    "Losslessly consolidate a visible subtree rooted at rootNodeId into one clean assistant summary card while keeping every original card intact underneath.",
  parameters: Schema.Struct({
    rootNodeId: TreeNodeId.annotate({
      description: "Visible root card id of the subtree to consolidate.",
    }),
    text: TrimmedNonEmptyString.check(Schema.isMaxLength(TREE_CHAT_MAX_TEXT_LENGTH)).annotate({
      description: "Clean consolidated summary Markdown.",
    }),
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  }),
  success: Schema.Struct({
    ok: Schema.Literal(true),
    id: TreeNodeId,
    parents: Schema.Array(TreeNodeId),
    hiddenIds: Schema.Array(TreeNodeId),
    seq: NonNegativeInt,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: TREE_CHAT_DEPS,
})
  .annotate(Tool.Title, "Consolidate Tree Chat subtree")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, treeChatThreadsOnly);

const TreeChatExpandTool = Tool.make(TREE_CHAT_EXPAND_TOOL_NAME, {
  description:
    "Expand a consolidated summary card back into its original underlying subtree, rewiring follow-up replies to the original root.",
  parameters: Schema.Struct({
    nodeId: TreeNodeId.annotate({ description: "Visible consolidated summary card id." }),
  }),
  success: Schema.Struct({
    ok: Schema.Literal(true),
    expandedNodeId: TreeNodeId,
    restoredIds: Schema.Array(TreeNodeId),
    latestSeq: NonNegativeInt,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: TREE_CHAT_DEPS,
})
  .annotate(Tool.Title, "Expand consolidated Tree Chat subtree")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, treeChatThreadsOnly);

const TreeChatExportTool = Tool.make(TREE_CHAT_EXPORT_TOOL_NAME, {
  description:
    "Mechanically export this thread's Tree Chat to two Markdown files: visible clean tree (<prefix>.md) and verbatim raw original transcript appendix (<prefix>.appendix.md).",
  parameters: Schema.Struct({
    outputDir: Schema.optional(
      TrimmedNonEmptyString.annotate({ description: "Optional absolute output directory." }),
    ),
    filePrefix: Schema.optional(
      TrimmedNonEmptyString.annotate({ description: "Optional filename prefix." }),
    ),
    includeContent: Schema.optional(
      Schema.Boolean.annotate({
        description: "Also include Markdown bodies in the response (default false).",
      }),
    ),
  }),
  success: Schema.Struct({
    ok: Schema.Literal(true),
    visiblePath: Schema.String,
    appendixPath: Schema.String,
    visibleCardCount: NonNegativeInt,
    rawCardCount: NonNegativeInt,
    consolidatedCount: NonNegativeInt,
    visibleBytes: NonNegativeInt,
    appendixBytes: NonNegativeInt,
    visibleMarkdown: Schema.optionalKey(Schema.String),
    appendixMarkdown: Schema.optionalKey(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: TREE_CHAT_DEPS,
})
  .annotate(Tool.Title, "Export Tree Chat to two Markdown files")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, treeChatThreadsOnly);

export const TreeChatToolkit = Toolkit.make(
  TreeChatReplyTool,
  TreeChatReadTool,
  TreeChatOutlineTool,
  TreeChatReactTool,
  TreeChatEditTool,
  TreeChatDeleteTool,
  TreeChatConsolidateTool,
  TreeChatExpandTool,
  TreeChatExportTool,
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
  // When focusing a consolidated summary card, include its hidden original source cards
  // (recursively for nested consolidations) so the agent can always inspect raw source history.
  const consolidationQueue: Array<TreeNodeId> = [focusId];
  let head = 0;
  while (head < consolidationQueue.length) {
    const currentId = consolidationQueue[head]!;
    head += 1;
    for (const node of nodes) {
      if (!included.has(node.id) && getTreeNodeConsolidatedById(node) === currentId) {
        included.add(node.id);
        consolidationQueue.push(node.id);
      }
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

const requireEnabledCaller = Effect.fn("TreeChatTools.requireEnabledCaller")(function* () {
  if (!isTreeChatPanelEnvEnabled()) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Tree Chat panel is disabled on this server.",
    });
  }
  return yield* requireCallingThread();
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
      [TREE_CHAT_OUTLINE_TOOL_NAME]: McpToolAccess.readsAsCaller((params) =>
        Effect.gen(function* () {
          const callerThread = yield* requireEnabledCaller();
          const outline = yield* treeChat
            .getOutline({ threadId: callerThread.threadId, ...params })
            .pipe(Effect.mapError(mapTreeChatError));
          return { ok: true as const, ...outline };
        }),
      ),
      [TREE_CHAT_CONSOLIDATE_TOOL_NAME]: McpToolAccess.actsAsCaller((params) =>
        Effect.gen(function* () {
          const callerThread = yield* requireEnabledCaller();
          const sourceRunId = yield* resolveActiveRunId(callerThread.threadId);
          const consolidated = yield* treeChat
            .consolidateSubtree({
              threadId: callerThread.threadId,
              rootNodeId: params.rootNodeId,
              text: params.text,
              sourceRunId,
              clientRequestId: params.clientRequestId ?? null,
            })
            .pipe(Effect.mapError(mapTreeChatError));
          return {
            ok: true as const,
            id: consolidated.node.id,
            parents: consolidated.node.parents,
            hiddenIds: consolidated.hiddenIds,
            seq: consolidated.node.seq,
          };
        }),
      ),
      [TREE_CHAT_EXPAND_TOOL_NAME]: McpToolAccess.actsAsCaller((params) =>
        Effect.gen(function* () {
          const callerThread = yield* requireEnabledCaller();
          const expanded = yield* treeChat
            .expandConsolidated({ threadId: callerThread.threadId, nodeId: params.nodeId })
            .pipe(Effect.mapError(mapTreeChatError));
          return { ok: true as const, ...expanded };
        }),
      ),
      [TREE_CHAT_EXPORT_TOOL_NAME]: McpToolAccess.readsAsCaller((params) =>
        Effect.gen(function* () {
          const callerThread = yield* requireEnabledCaller();
          const { visibleMarkdown, appendixMarkdown, ...summary } = yield* treeChat
            .exportMarkdown({
              threadId: callerThread.threadId,
              outputDir: params.outputDir,
              filePrefix: params.filePrefix,
            })
            .pipe(Effect.mapError(mapTreeChatError));
          return {
            ok: true as const,
            ...summary,
            ...(params.includeContent === true ? { visibleMarkdown, appendixMarkdown } : {}),
          };
        }),
      ),
    };
  }),
);
