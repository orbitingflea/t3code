import {
  NonNegativeInt,
  OrchestratorMcpClientRequestId,
  OrchestratorMcpFailure,
  ThreadId,
  TREE_CHAT_MAX_QUOTE_LENGTH,
  TREE_CHAT_MAX_TEXT_LENGTH,
  TREE_CHAT_READ_TOOL_NAME,
  TREE_CHAT_REPLY_TOOL_NAME,
  TreeChatCompactionBoundary,
  TreeChatNode,
  TreeNodeId,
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
      description: "Markdown text for the Tree Chat card.",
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

export const TreeChatToolkit = Toolkit.make(TreeChatReplyTool, TreeChatReadTool);

function collectParentIds(input: {
  readonly parentId?: TreeNodeId | undefined;
  readonly parentIds?: ReadonlyArray<TreeNodeId> | undefined;
}): ReadonlyArray<TreeNodeId> {
  const ordered: Array<TreeNodeId> = [];
  const seen = new Set<TreeNodeId>();
  const add = (id: TreeNodeId) => {
    if (!seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  };
  if (input.parentId !== undefined) add(input.parentId);
  for (const id of input.parentIds ?? []) add(id);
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
          const parentIds = collectParentIds(params);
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
    };
  }),
);
