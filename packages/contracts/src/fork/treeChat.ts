import { Rpc } from "effect/rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "../auth.ts";
import {
  NonNegativeInt,
  PositiveInt,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";

export const TreeNodeId = TrimmedNonEmptyString.pipe(Schema.brand("TreeNodeId"));
export type TreeNodeId = typeof TreeNodeId.Type;

export const TreeNodeRole = Schema.Literals(["user", "assistant"]);
export type TreeNodeRole = typeof TreeNodeRole.Type;

export const TREE_CHAT_MAX_TEXT_LENGTH = 64_000;
export const TREE_CHAT_MAX_QUOTE_LENGTH = 4_000;

export const TREE_CHAT_REPLY_TOOL_NAME = "tree_chat_reply" as const;
export const TREE_CHAT_READ_TOOL_NAME = "tree_chat_read" as const;

export const TreeChatNode = Schema.Struct({
  id: TreeNodeId,
  threadId: ThreadId,
  parents: Schema.Array(TreeNodeId),
  role: TreeNodeRole,
  text: Schema.String,
  quote: Schema.NullOr(Schema.String),
  sourceRunId: Schema.NullOr(RunId),
  editedFromId: Schema.NullOr(TreeNodeId),
  createdAt: Schema.String,
  seq: PositiveInt,
});
export type TreeChatNode = typeof TreeChatNode.Type;

export const TreeChatCompactionBoundary = Schema.Struct({
  id: Schema.String,
  createdAt: Schema.String,
  summary: Schema.NullOr(Schema.String),
});
export type TreeChatCompactionBoundary = typeof TreeChatCompactionBoundary.Type;

export const TreeChatSnapshot = Schema.Struct({
  threadId: ThreadId,
  nodes: Schema.Array(TreeChatNode),
  compactions: Schema.Array(TreeChatCompactionBoundary),
  latestSeq: NonNegativeInt,
});
export type TreeChatSnapshot = typeof TreeChatSnapshot.Type;

export class TreeChatError extends Schema.TaggedError<TreeChatError>()("TreeChatError", {
  code: Schema.Literals(["disabled", "not_found", "invalid_request", "internal"]),
  message: Schema.String,
}) {}

export const TREE_CHAT_WS_METHODS = {
  getTree: "fork.treeChat.getTree",
  postUserNode: "fork.treeChat.postUserNode",
  subscribe: "fork.treeChat.subscribe",
} as const;

export const TreeChatGetTreeInput = Schema.Struct({
  threadId: ThreadId,
});
export type TreeChatGetTreeInput = typeof TreeChatGetTreeInput.Type;

export const TreeChatPostUserNodeInput = Schema.Struct({
  threadId: ThreadId,
  parentIds: Schema.Array(TreeNodeId),
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(TREE_CHAT_MAX_TEXT_LENGTH)),
  quote: Schema.optionalKey(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(TREE_CHAT_MAX_QUOTE_LENGTH))),
  ),
  editedFromId: Schema.optionalKey(Schema.NullOr(TreeNodeId)),
  clientRequestId: TrimmedNonEmptyString,
});
export type TreeChatPostUserNodeInput = typeof TreeChatPostUserNodeInput.Type;

export const TreeChatPostUserNodeResult = Schema.Struct({
  node: TreeChatNode,
  latestSeq: NonNegativeInt,
});
export type TreeChatPostUserNodeResult = typeof TreeChatPostUserNodeResult.Type;

export const TreeChatSubscribeInput = Schema.Struct({
  threadId: ThreadId,
});
export type TreeChatSubscribeInput = typeof TreeChatSubscribeInput.Type;

export const TreeChatStreamEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    snapshot: TreeChatSnapshot,
  }),
  Schema.Struct({
    type: Schema.Literal("node.added"),
    threadId: ThreadId,
    node: TreeChatNode,
    latestSeq: NonNegativeInt,
  }),
]);
export type TreeChatStreamEvent = typeof TreeChatStreamEvent.Type;

export const WsTreeChatGetTreeRpc = Rpc.make(TREE_CHAT_WS_METHODS.getTree, {
  payload: TreeChatGetTreeInput,
  success: TreeChatSnapshot,
  error: Schema.Union([EnvironmentAuthorizationError, TreeChatError]),
});

export const WsTreeChatPostUserNodeRpc = Rpc.make(TREE_CHAT_WS_METHODS.postUserNode, {
  payload: TreeChatPostUserNodeInput,
  success: TreeChatPostUserNodeResult,
  error: Schema.Union([EnvironmentAuthorizationError, TreeChatError]),
});

export const WsTreeChatSubscribeRpc = Rpc.make(TREE_CHAT_WS_METHODS.subscribe, {
  payload: TreeChatSubscribeInput,
  success: TreeChatStreamEvent,
  error: Schema.Union([EnvironmentAuthorizationError, TreeChatError]),
  stream: true,
});
