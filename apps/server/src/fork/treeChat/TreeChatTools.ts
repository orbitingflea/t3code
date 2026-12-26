import { getTreeNodeUpdatedSeq } from "@t3tools/contracts/fork/treeChatTopology";
import {
  NonNegativeInt,
  type RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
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
  type TreeChatError,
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
import { selectNeighborhood } from "./treeChatGraph.ts";
import { treeChatThreadsOnly } from "./TreeChatMcpAccess.ts";
import * as TreeChatService from "./TreeChatService.ts";

const TREE_CHAT_DEPS = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
];

const isMcpFailure = Schema.is(OrchestratorMcpFailure);
const NodeIdArray = Schema.Array(TreeNodeId);
const CardText = TrimmedNonEmptyString.check(Schema.isMaxLength(TREE_CHAT_MAX_TEXT_LENGTH));
const CardQuote = Schema.String.check(Schema.isMaxLength(TREE_CHAT_MAX_QUOTE_LENGTH));

function makeTreeChatTool<
  const Name extends string,
  Parameters extends Schema.Struct.Fields,
  Success extends Schema.Struct.Fields,
>(
  name: Name,
  spec: {
    readonly title: string;
    readonly description: string;
    readonly parameters: Parameters;
    readonly success: Success;
    readonly readonly?: boolean;
    readonly idempotent?: boolean;
  },
) {
  return Tool.make(name, {
    description: spec.description,
    parameters: Schema.Struct(spec.parameters),
    success: Schema.Struct({ ok: Schema.Literal(true), ...spec.success }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: TREE_CHAT_DEPS,
  })
    .annotate(Tool.Title, spec.title)
    .annotate(Tool.Readonly, spec.readonly ?? true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, spec.idempotent ?? false)
    .annotate(Tool.OpenWorld, false)
    .annotate(McpSchema.EnabledWhen, treeChatThreadsOnly);
}

const TreeChatReplyTool = makeTreeChatTool(TREE_CHAT_REPLY_TOOL_NAME, {
  title: "Reply on Tree Chat canvas",
  description:
    "Add an assistant card to this thread's right-panel Tree Chat canvas (root card when parentId/parentIds are omitted, or child of one or more parent cards). Call multiple times in a turn to create sibling or chained cards.",
  parameters: {
    text: CardText.annotate({
      description:
        "Markdown text for the Tree Chat card. Supports local images (![alt](/abs/path.png)), clickable file links, ```diff fences, ```mermaid diagrams, and interactive ```tree-chart JSON blocks (bar-chart, line-chart, grouped-bar, architecture, code-diff, metric-compare).",
    }),
    parentId: Schema.optional(
      TreeNodeId.annotate({
        description: "Parent card id to reply under. Omit for a root card or when using parentIds.",
      }),
    ),
    parentIds: Schema.optional(
      NodeIdArray.annotate({
        description: "One or more parent card ids (for branching or multi-parent merge cards).",
      }),
    ),
    quote: Schema.optional(
      CardQuote.annotate({ description: "Optional quoted excerpt from a parent card." }),
    ),
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  },
  success: { id: TreeNodeId, parents: NodeIdArray, seq: NonNegativeInt },
});

const TreeChatReadTool = makeTreeChatTool(TREE_CHAT_READ_TOOL_NAME, {
  title: "Read Tree Chat canvas",
  description:
    "Read cards and compaction boundaries from this thread's right-panel Tree Chat canvas. Pass nodeId to focus on one card, its ancestors, and its direct children.",
  idempotent: true,
  parameters: {
    nodeId: Schema.optional(
      TreeNodeId.annotate({
        description: "Optional card id to return along with its ancestor path and direct children.",
      }),
    ),
    afterSeq: Schema.optional(
      NonNegativeInt.annotate({
        description: "Return only cards created or updated after this sequence.",
      }),
    ),
  },
  success: {
    threadId: ThreadId,
    latestSeq: NonNegativeInt,
    nodes: Schema.Array(TreeChatNode),
    compactions: Schema.Array(TreeChatCompactionBoundary),
  },
});

const TreeChatReactTool = makeTreeChatTool(TREE_CHAT_REACT_TOOL_NAME, {
  title: "React to Tree Chat card",
  description:
    "Add or remove a basic emoji reaction on a Tree Chat card in this thread. Use this for simple acknowledgments or agreement instead of posting a new card.",
  idempotent: true,
  parameters: {
    nodeId: TreeNodeId.annotate({ description: "Card id to react to." }),
    emoji: TreeChatReactionEmoji.annotate({ description: "Basic emoji reaction." }),
    active: Schema.optional(
      Schema.Boolean.annotate({
        description: "Set true to add (default) or false to remove the assistant reaction.",
      }),
    ),
  },
  success: {
    id: TreeNodeId,
    reactions: Schema.Array(TreeChatReaction),
    seq: NonNegativeInt,
  },
});

const TreeChatEditTool = makeTreeChatTool(TREE_CHAT_EDIT_TOOL_NAME, {
  title: "Edit Tree Chat card",
  description:
    "Edit any card (assistant or user) on this thread's Tree Chat canvas in place: update its text, set or clear its quote, or change parent links via parentIds (full replacement, including [] for a root card), addParentIds, or removeParentIds.",
  idempotent: true,
  parameters: {
    nodeId: TreeNodeId.annotate({ description: "Card id (assistant or user) to update in place." }),
    text: Schema.optional(
      CardText.annotate({
        description:
          "Replacement Markdown text for the card. Supports local images, clickable file links, ```diff fences, ```mermaid diagrams, and interactive ```tree-chart JSON blocks.",
      }),
    ),
    quote: Schema.optional(
      Schema.NullOr(CardQuote).annotate({
        description: "Replacement quoted excerpt. Pass an empty string or null to clear the quote.",
      }),
    ),
    parentIds: Schema.optional(
      NodeIdArray.annotate({
        description:
          "Replace the card's full parent list (pass [] to make it a root card). Cannot be combined with addParentIds or removeParentIds.",
      }),
    ),
    addParentIds: Schema.optional(
      NodeIdArray.check(Schema.isMinLength(1)).annotate({
        description: "Additional parent card ids to link into this card without creating cycles.",
      }),
    ),
    removeParentIds: Schema.optional(
      NodeIdArray.check(Schema.isMinLength(1)).annotate({
        description: "Parent card ids to unlink from this card.",
      }),
    ),
  },
  success: {
    id: TreeNodeId,
    role: TreeNodeRole,
    parents: NodeIdArray,
    quote: Schema.NullOr(Schema.String),
    seq: NonNegativeInt,
  },
});

const TreeChatDeleteTool = makeTreeChatTool(TREE_CHAT_DELETE_TOOL_NAME, {
  title: "Delete Tree Chat cards",
  description:
    "Delete one or more cards (assistant or user) from this thread's Tree Chat canvas. By default, removes only the target card(s) and splices surviving children to their nearest surviving ancestor parents. Set cascade: true to also delete descendants whose parents are all deleted while preserving shared merge cards that keep an outside parent.",
  parameters: {
    nodeId: Schema.optional(
      TreeNodeId.annotate({ description: "Single card id to delete. Omit when using nodeIds." }),
    ),
    nodeIds: Schema.optional(
      NodeIdArray.check(Schema.isMinLength(1)).annotate({
        description: "One or more card ids to delete in one atomic operation.",
      }),
    ),
    cascade: Schema.optional(
      Schema.Boolean.annotate({
        description:
          "Set true to also delete descendants whose parents are all deleted (shared merge cards with surviving parents are kept). Defaults to false (splice surviving children to surviving ancestors).",
      }),
    ),
  },
  success: {
    deletedIds: NodeIdArray,
    updatedNodes: Schema.Array(Schema.Struct({ id: TreeNodeId, parents: NodeIdArray })),
    latestSeq: NonNegativeInt,
  },
});

const TreeChatOutlineNodeSchema = Schema.Struct({
  id: TreeNodeId,
  parentId: Schema.NullOr(TreeNodeId),
  extraParentIds: NodeIdArray,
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

const TreeChatOutlineTool = makeTreeChatTool(TREE_CHAT_OUTLINE_TOOL_NAME, {
  title: "Read Tree Chat spatial outline and viewport",
  description:
    "On-demand spatial map of this thread's Tree Chat: strict left-to-right visible outline matching screen order (no numeric coordinates), done/consolidation status, plus current viewport visibility and focused card.",
  idempotent: true,
  parameters: {
    branchRootId: Schema.optional(
      TreeNodeId.annotate({ description: "Optional visible root card id." }),
    ),
    viewportOnly: Schema.optional(
      Schema.Boolean.annotate({
        description: "Return only viewport visibility, focused card, and counts.",
      }),
    ),
  },
  success: {
    threadId: ThreadId,
    latestSeq: NonNegativeInt,
    visibleCardCount: NonNegativeInt,
    totalCardCount: NonNegativeInt,
    undoneCount: NonNegativeInt,
    consolidatedCount: NonNegativeInt,
    viewport: Schema.NullOr(TreeChatViewportState),
    nodes: Schema.Array(TreeChatOutlineNodeSchema),
    outlineMarkdown: Schema.String,
  },
});

const TreeChatConsolidateTool = makeTreeChatTool(TREE_CHAT_CONSOLIDATE_TOOL_NAME, {
  title: "Consolidate Tree Chat subtree",
  description:
    "Losslessly consolidate a visible subtree rooted at rootNodeId into one clean assistant summary card while keeping every original card intact underneath.",
  parameters: {
    rootNodeId: TreeNodeId.annotate({
      description: "Visible root card id of the subtree to consolidate.",
    }),
    text: CardText.annotate({ description: "Clean consolidated summary Markdown." }),
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  },
  success: { id: TreeNodeId, parents: NodeIdArray, hiddenIds: NodeIdArray, seq: NonNegativeInt },
});

const TreeChatExpandTool = makeTreeChatTool(TREE_CHAT_EXPAND_TOOL_NAME, {
  title: "Expand consolidated Tree Chat subtree",
  description:
    "Expand a consolidated summary card back into its original underlying subtree, rewiring follow-up replies to the original root.",
  parameters: {
    nodeId: TreeNodeId.annotate({ description: "Visible consolidated summary card id." }),
  },
  success: {
    expandedNodeId: TreeNodeId,
    restoredIds: NodeIdArray,
    latestSeq: NonNegativeInt,
  },
});

const TreeChatExportTool = makeTreeChatTool(TREE_CHAT_EXPORT_TOOL_NAME, {
  title: "Export Tree Chat to two Markdown files",
  description:
    "Mechanically export this thread's Tree Chat to two Markdown files: visible clean tree (<prefix>.md) and verbatim raw original transcript appendix (<prefix>.appendix.md).",
  readonly: false,
  idempotent: true,
  parameters: {
    outputDir: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description:
          "Optional absolute output directory within the thread workspace or server Tree Chat export directory.",
      }),
    ),
    filePrefix: Schema.optional(
      TrimmedNonEmptyString.annotate({ description: "Optional filename prefix." }),
    ),
    includeContent: Schema.optional(
      Schema.Boolean.annotate({
        description: "Also include Markdown bodies in the response (default false).",
      }),
    ),
  },
  success: {
    visiblePath: Schema.String,
    appendixPath: Schema.String,
    visibleCardCount: NonNegativeInt,
    rawCardCount: NonNegativeInt,
    consolidatedCount: NonNegativeInt,
    visibleBytes: NonNegativeInt,
    appendixBytes: NonNegativeInt,
    visibleMarkdown: Schema.optionalKey(Schema.String),
    appendixMarkdown: Schema.optionalKey(Schema.String),
  },
});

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

const collectIds = (
  single: TreeNodeId | undefined,
  many: ReadonlyArray<TreeNodeId> = [],
): ReadonlyArray<TreeNodeId> => (single === undefined ? many : [single, ...many]);

function mapTreeChatError(error: TreeChatError | OrchestratorMcpFailure) {
  if (isMcpFailure(error)) return error;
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

const callerThreadId = Effect.flatMap(McpInvocationContext.McpInvocationContext, ({ thread }) =>
  thread === undefined
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Tree Chat tools require a thread caller.",
        }),
      )
    : Effect.succeed(thread.threadId),
);

const handleRead = <P, A>(
  run: (threadId: ThreadId, params: P) => Effect.Effect<A, TreeChatError | OrchestratorMcpFailure>,
) =>
  McpToolAccess.readsAsCaller((params: P) =>
    callerThreadId.pipe(
      Effect.flatMap((threadId) => run(threadId, params)),
      Effect.mapError(mapTreeChatError),
    ),
  );

const handleAct = <P, A>(
  run: (
    threadId: ThreadId,
    params: P,
    activeRunId: RunId | null,
  ) => Effect.Effect<A, TreeChatError | OrchestratorMcpFailure>,
) =>
  McpToolAccess.actsAsCaller((params: P, activeRunId) =>
    callerThreadId.pipe(
      Effect.flatMap((threadId) => run(threadId, params, activeRunId)),
      Effect.mapError(mapTreeChatError),
    ),
  );

export const layerHandlers = McpToolAccess.toLayer(
  TreeChatToolkit,
  Effect.gen(function* () {
    const treeChat = yield* TreeChatService.orUnavailable;
    return {
      [TREE_CHAT_REPLY_TOOL_NAME]: handleAct((threadId, params, activeRunId) =>
        treeChat
          .postAssistantNode({
            threadId,
            parentIds: collectIds(params.parentId, params.parentIds),
            text: params.text,
            quote: params.quote ?? null,
            sourceRunId: activeRunId,
            clientRequestId: params.clientRequestId ?? null,
          })
          .pipe(
            Effect.map(({ node: { id, parents, seq } }) => ({
              ok: true as const,
              id,
              parents,
              seq,
            })),
          ),
      ),
      [TREE_CHAT_READ_TOOL_NAME]: handleRead((threadId, params) =>
        Effect.gen(function* () {
          const snapshot = yield* treeChat.getTree(
            threadId,
            params.nodeId === undefined ? { afterSeq: params.afterSeq } : undefined,
          );
          if (params.nodeId === undefined) return { ok: true as const, ...snapshot };
          const neighborhood = selectNeighborhood(snapshot.nodes, params.nodeId);
          if (neighborhood.length === 0) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `Tree Chat card ${params.nodeId} was not found.`,
            });
          }
          const nodes =
            params.afterSeq === undefined
              ? neighborhood
              : neighborhood.filter((node) => getTreeNodeUpdatedSeq(node) > params.afterSeq!);
          return { ok: true as const, ...snapshot, nodes };
        }),
      ),
      [TREE_CHAT_REACT_TOOL_NAME]: handleAct((threadId, params) =>
        treeChat
          .setReaction({
            threadId,
            nodeId: params.nodeId,
            actor: "assistant",
            emoji: params.emoji,
            active: params.active ?? true,
          })
          .pipe(
            Effect.map(({ node: { id, reactions, seq } }) => ({
              ok: true as const,
              id,
              reactions,
              seq,
            })),
          ),
      ),
      [TREE_CHAT_EDIT_TOOL_NAME]: handleAct((threadId, params) =>
        treeChat.editNode({ threadId, ...params }).pipe(
          Effect.map(({ node: { id, role, parents, quote, seq } }) => ({
            ok: true as const,
            id,
            role,
            parents,
            quote,
            seq,
          })),
        ),
      ),
      [TREE_CHAT_DELETE_TOOL_NAME]: handleAct((threadId, params) =>
        Effect.gen(function* () {
          const nodeIds = collectIds(params.nodeId, params.nodeIds);
          if (nodeIds.length === 0) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Provide nodeId, nodeIds, or both.",
            });
          }
          const deleted = yield* treeChat.deleteNodes({
            threadId,
            nodeIds,
            cascade: params.cascade,
          });
          return {
            ok: true as const,
            deletedIds: deleted.deletedIds,
            updatedNodes: deleted.updatedNodes.map(({ id, parents }) => ({ id, parents })),
            latestSeq: deleted.latestSeq,
          };
        }),
      ),
      [TREE_CHAT_OUTLINE_TOOL_NAME]: handleRead((threadId, params) =>
        treeChat
          .getOutline({ threadId, ...params })
          .pipe(Effect.map((outline) => ({ ok: true as const, ...outline }))),
      ),
      [TREE_CHAT_CONSOLIDATE_TOOL_NAME]: handleAct((threadId, params, activeRunId) =>
        treeChat
          .consolidateSubtree({
            threadId,
            rootNodeId: params.rootNodeId,
            text: params.text,
            sourceRunId: activeRunId,
            clientRequestId: params.clientRequestId ?? null,
          })
          .pipe(
            Effect.map(({ node: { id, parents, seq }, hiddenIds }) => ({
              ok: true as const,
              id,
              parents,
              hiddenIds,
              seq,
            })),
          ),
      ),
      [TREE_CHAT_EXPAND_TOOL_NAME]: handleAct((threadId, params) =>
        treeChat
          .expandConsolidated({ threadId, nodeId: params.nodeId })
          .pipe(Effect.map((expanded) => ({ ok: true as const, ...expanded }))),
      ),
      [TREE_CHAT_EXPORT_TOOL_NAME]: handleAct((threadId, params) =>
        treeChat
          .exportMarkdown({ threadId, outputDir: params.outputDir, filePrefix: params.filePrefix })
          .pipe(
            Effect.map(({ visibleMarkdown, appendixMarkdown, ...summary }) => ({
              ok: true as const,
              ...summary,
              ...(params.includeContent === true ? { visibleMarkdown, appendixMarkdown } : {}),
            })),
          ),
      ),
    };
  }),
);
