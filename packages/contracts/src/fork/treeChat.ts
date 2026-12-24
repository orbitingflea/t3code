import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { AuthOrchestrationOperateScope, EnvironmentAuthorizationError } from "../auth.ts";
import {
  GitRefName,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import { ChatAttachmentId } from "../chatAttachment.ts";
import { ModelSelection } from "../modelSelection.ts";
import { ThreadGroup } from "../orchestrationV2.ts";
import { ProviderInteractionMode, RuntimeMode } from "../providerPolicy.ts";
import { VoiceMessageTranscriptEntry } from "./voiceTranscription.ts";

export const TreeNodeId = TrimmedNonEmptyString.pipe(Schema.brand("TreeNodeId"));
export type TreeNodeId = typeof TreeNodeId.Type;

export const TreeNodeRole = Schema.Literals(["user", "assistant"]);
export type TreeNodeRole = typeof TreeNodeRole.Type;

export const TREE_CHAT_MAX_TEXT_LENGTH = 64_000;
export const TREE_CHAT_MAX_QUOTE_LENGTH = 4_000;

export const TREE_CHAT_REACTION_EMOJIS = [
  "👍",
  "👌",
  "✅",
  "👀",
  "🤔",
  "❤️",
  "🎉",
  "😂",
  "👎",
] as const;

export const TreeChatDoneOverride = Schema.Literals(["done", "undone"]);
export type TreeChatDoneOverride = typeof TreeChatDoneOverride.Type;

export const TreeChatReactionEmoji = Schema.Literals(TREE_CHAT_REACTION_EMOJIS);
export type TreeChatReactionEmoji = typeof TreeChatReactionEmoji.Type;

export const TreeChatReaction = Schema.Struct({
  actor: TreeNodeRole,
  emoji: TreeChatReactionEmoji,
  createdAt: Schema.String,
});
export type TreeChatReaction = typeof TreeChatReaction.Type;

export const TREE_CHAT_REPLY_TOOL_NAME = "tree_chat_reply" as const;
export const TREE_CHAT_READ_TOOL_NAME = "tree_chat_read" as const;
export const TREE_CHAT_REACT_TOOL_NAME = "tree_chat_react" as const;
export const TREE_CHAT_EDIT_TOOL_NAME = "tree_chat_edit" as const;
export const TREE_CHAT_DELETE_TOOL_NAME = "tree_chat_delete" as const;
export const TREE_CHAT_OUTLINE_TOOL_NAME = "tree_chat_outline" as const;
export const TREE_CHAT_CONSOLIDATE_TOOL_NAME = "tree_chat_consolidate" as const;
export const TREE_CHAT_EXPAND_TOOL_NAME = "tree_chat_expand" as const;
export const TREE_CHAT_EXPORT_TOOL_NAME = "tree_chat_export" as const;

export const TreeChatVoiceAttachment = Schema.Struct({
  attachmentId: ChatAttachmentId,
  fileName: TrimmedNonEmptyString,
  mimeType: TrimmedNonEmptyString,
  sizeBytes: PositiveInt,
});
export type TreeChatVoiceAttachment = typeof TreeChatVoiceAttachment.Type;

export const TreeChatNodeVoice = Schema.Struct({
  ...TreeChatVoiceAttachment.fields,
  ...VoiceMessageTranscriptEntry.fields,
});
export type TreeChatNodeVoice = typeof TreeChatNodeVoice.Type;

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
  updatedSeq: Schema.optionalKey(PositiveInt),
  reactions: Schema.Array(TreeChatReaction),
  doneOverride: Schema.NullOr(TreeChatDoneOverride),
  consolidatedFromIds: Schema.optionalKey(Schema.Array(TreeNodeId)),
  consolidatedById: Schema.optionalKey(Schema.NullOr(TreeNodeId)),
  voice: Schema.optionalKey(TreeChatNodeVoice),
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
  editUserNode: "fork.treeChat.editUserNode",
  deleteUserNode: "fork.treeChat.deleteUserNode",
  setReaction: "fork.treeChat.setReaction",
  setDoneOverride: "fork.treeChat.setDoneOverride",
  expandConsolidated: "fork.treeChat.expandConsolidated",
  dispatchAction: "fork.treeChat.dispatchAction",
  reportViewport: "fork.treeChat.reportViewport",
  subscribe: "fork.treeChat.subscribe",
} as const;

export const TreeChatGetTreeInput = Schema.Struct({
  threadId: ThreadId,
});
export type TreeChatGetTreeInput = typeof TreeChatGetTreeInput.Type;

export const TreeChatCreateThreadInput = Schema.Struct({
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  branch: Schema.NullOr(GitRefName),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  group: Schema.optionalKey(ThreadGroup),
});
export type TreeChatCreateThreadInput = typeof TreeChatCreateThreadInput.Type;

export const TreeChatPostUserNodeInput = Schema.Struct({
  threadId: ThreadId,
  parentIds: Schema.Array(TreeNodeId),
  text: Schema.String.check(Schema.isMaxLength(TREE_CHAT_MAX_TEXT_LENGTH)),
  quote: Schema.optionalKey(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(TREE_CHAT_MAX_QUOTE_LENGTH))),
  ),
  editedFromId: Schema.optionalKey(Schema.NullOr(TreeNodeId)),
  voice: Schema.optionalKey(TreeChatVoiceAttachment),
  createThread: Schema.optionalKey(TreeChatCreateThreadInput),
  clientRequestId: TrimmedNonEmptyString,
});
export type TreeChatPostUserNodeInput = typeof TreeChatPostUserNodeInput.Type;

export const TreeChatEditUserNodeInput = Schema.Struct({
  threadId: ThreadId,
  nodeId: TreeNodeId,
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(TREE_CHAT_MAX_TEXT_LENGTH)),
  clientRequestId: TrimmedNonEmptyString,
});
export type TreeChatEditUserNodeInput = typeof TreeChatEditUserNodeInput.Type;

export const TreeChatSetReactionInput = Schema.Struct({
  threadId: ThreadId,
  nodeId: TreeNodeId,
  emoji: TreeChatReactionEmoji,
  active: Schema.Boolean,
});
export type TreeChatSetReactionInput = typeof TreeChatSetReactionInput.Type;

export const TreeChatSetDoneOverrideInput = Schema.Struct({
  threadId: ThreadId,
  nodeId: TreeNodeId,
  doneOverride: Schema.NullOr(TreeChatDoneOverride),
});
export type TreeChatSetDoneOverrideInput = typeof TreeChatSetDoneOverrideInput.Type;

export const TreeChatDeleteUserNodeInput = Schema.Struct({
  threadId: ThreadId,
  nodeId: TreeNodeId,
});
export type TreeChatDeleteUserNodeInput = typeof TreeChatDeleteUserNodeInput.Type;

export const TreeChatDeleteUserNodeResult = Schema.Struct({
  deletedIds: Schema.Array(TreeNodeId),
  updatedNodes: Schema.Array(TreeChatNode),
  latestSeq: NonNegativeInt,
});
export type TreeChatDeleteUserNodeResult = typeof TreeChatDeleteUserNodeResult.Type;

export const TreeChatExpandConsolidatedInput = Schema.Struct({
  threadId: ThreadId,
  nodeId: TreeNodeId,
});
export type TreeChatExpandConsolidatedInput = typeof TreeChatExpandConsolidatedInput.Type;

export const TreeChatExpandConsolidatedResult = Schema.Struct({
  expandedNodeId: TreeNodeId,
  restoredIds: Schema.Array(TreeNodeId),
  latestSeq: NonNegativeInt,
});
export type TreeChatExpandConsolidatedResult = typeof TreeChatExpandConsolidatedResult.Type;

export const TreeChatActionKind = Schema.Literals([
  "card.tldr",
  "card.refresh",
  "card.consolidate_subtree",
  "tree.check_gaps",
  "tree.organize",
]);
export type TreeChatActionKind = typeof TreeChatActionKind.Type;

export const TreeChatDispatchActionInput = Schema.Struct({
  threadId: ThreadId,
  action: TreeChatActionKind,
  nodeId: Schema.optionalKey(TreeNodeId),
  clientRequestId: TrimmedNonEmptyString,
});
export type TreeChatDispatchActionInput = typeof TreeChatDispatchActionInput.Type;

export const TreeChatDispatchActionResult = Schema.Struct({
  ok: Schema.Literal(true),
  action: TreeChatActionKind,
  nodeId: Schema.NullOr(TreeNodeId),
});
export type TreeChatDispatchActionResult = typeof TreeChatDispatchActionResult.Type;

export const TreeChatViewportMode = Schema.Literals(["read", "overview"]);
export type TreeChatViewportMode = typeof TreeChatViewportMode.Type;

export const TreeChatReportViewportInput = Schema.Struct({
  threadId: ThreadId,
  focusedNodeId: Schema.NullOr(TreeNodeId),
  visibleNodeIds: Schema.Array(TreeNodeId),
  viewMode: TreeChatViewportMode,
});
export type TreeChatReportViewportInput = typeof TreeChatReportViewportInput.Type;

export const TreeChatReportViewportResult = Schema.Struct({
  ok: Schema.Literal(true),
});
export type TreeChatReportViewportResult = typeof TreeChatReportViewportResult.Type;

export const TreeChatViewportState = Schema.Struct({
  focusedNodeId: Schema.NullOr(TreeNodeId),
  visibleNodeIds: Schema.Array(TreeNodeId),
  viewMode: TreeChatViewportMode,
  updatedAt: Schema.String,
});
export type TreeChatViewportState = typeof TreeChatViewportState.Type;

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
  Schema.Struct({
    type: Schema.Literal("node.updated"),
    threadId: ThreadId,
    node: TreeChatNode,
    latestSeq: NonNegativeInt,
  }),
  Schema.Struct({
    type: Schema.Literal("nodes.deleted"),
    threadId: ThreadId,
    deletedIds: Schema.Array(TreeNodeId),
    updatedNodes: Schema.Array(TreeChatNode),
    latestSeq: NonNegativeInt,
  }),
]);
export type TreeChatStreamEvent = typeof TreeChatStreamEvent.Type;

const WsTreeChatGetTreeRpc = Rpc.make(TREE_CHAT_WS_METHODS.getTree, {
  payload: TreeChatGetTreeInput,
  success: TreeChatSnapshot,
  error: Schema.Union([EnvironmentAuthorizationError, TreeChatError]),
});

const WsTreeChatPostUserNodeRpc = Rpc.make(TREE_CHAT_WS_METHODS.postUserNode, {
  payload: TreeChatPostUserNodeInput,
  success: TreeChatPostUserNodeResult,
  error: Schema.Union([EnvironmentAuthorizationError, TreeChatError]),
});

const WsTreeChatEditUserNodeRpc = Rpc.make(TREE_CHAT_WS_METHODS.editUserNode, {
  payload: TreeChatEditUserNodeInput,
  success: TreeChatPostUserNodeResult,
  error: Schema.Union([EnvironmentAuthorizationError, TreeChatError]),
});

const WsTreeChatSetReactionRpc = Rpc.make(TREE_CHAT_WS_METHODS.setReaction, {
  payload: TreeChatSetReactionInput,
  success: TreeChatPostUserNodeResult,
  error: Schema.Union([EnvironmentAuthorizationError, TreeChatError]),
});

const WsTreeChatSetDoneOverrideRpc = Rpc.make(TREE_CHAT_WS_METHODS.setDoneOverride, {
  payload: TreeChatSetDoneOverrideInput,
  success: TreeChatPostUserNodeResult,
  error: Schema.Union([EnvironmentAuthorizationError, TreeChatError]),
});

const WsTreeChatDeleteUserNodeRpc = Rpc.make(TREE_CHAT_WS_METHODS.deleteUserNode, {
  payload: TreeChatDeleteUserNodeInput,
  success: TreeChatDeleteUserNodeResult,
  error: Schema.Union([EnvironmentAuthorizationError, TreeChatError]),
});

const WsTreeChatExpandConsolidatedRpc = Rpc.make(TREE_CHAT_WS_METHODS.expandConsolidated, {
  payload: TreeChatExpandConsolidatedInput,
  success: TreeChatExpandConsolidatedResult,
  error: Schema.Union([EnvironmentAuthorizationError, TreeChatError]),
});

const WsTreeChatDispatchActionRpc = Rpc.make(TREE_CHAT_WS_METHODS.dispatchAction, {
  payload: TreeChatDispatchActionInput,
  success: TreeChatDispatchActionResult,
  error: Schema.Union([EnvironmentAuthorizationError, TreeChatError]),
});

const WsTreeChatReportViewportRpc = Rpc.make(TREE_CHAT_WS_METHODS.reportViewport, {
  payload: TreeChatReportViewportInput,
  success: TreeChatReportViewportResult,
  error: Schema.Union([EnvironmentAuthorizationError, TreeChatError]),
});

const WsTreeChatSubscribeRpc = Rpc.make(TREE_CHAT_WS_METHODS.subscribe, {
  payload: TreeChatSubscribeInput,
  success: TreeChatStreamEvent,
  error: Schema.Union([EnvironmentAuthorizationError, TreeChatError]),
  stream: true,
});

export const WS_TREE_CHAT_RPCS = [
  WsTreeChatGetTreeRpc,
  WsTreeChatPostUserNodeRpc,
  WsTreeChatEditUserNodeRpc,
  WsTreeChatDeleteUserNodeRpc,
  WsTreeChatSetReactionRpc,
  WsTreeChatSetDoneOverrideRpc,
  WsTreeChatExpandConsolidatedRpc,
  WsTreeChatDispatchActionRpc,
  WsTreeChatReportViewportRpc,
  WsTreeChatSubscribeRpc,
] as const;

export const TREE_CHAT_GUARDED_RPC_SCOPES = {
  [TREE_CHAT_WS_METHODS.postUserNode]: AuthOrchestrationOperateScope,
  [TREE_CHAT_WS_METHODS.editUserNode]: AuthOrchestrationOperateScope,
  [TREE_CHAT_WS_METHODS.deleteUserNode]: AuthOrchestrationOperateScope,
  [TREE_CHAT_WS_METHODS.setReaction]: AuthOrchestrationOperateScope,
  [TREE_CHAT_WS_METHODS.setDoneOverride]: AuthOrchestrationOperateScope,
  [TREE_CHAT_WS_METHODS.expandConsolidated]: AuthOrchestrationOperateScope,
  [TREE_CHAT_WS_METHODS.dispatchAction]: AuthOrchestrationOperateScope,
  [TREE_CHAT_WS_METHODS.reportViewport]: AuthOrchestrationOperateScope,
} as const;

export const TREE_CHAT_RPC_AGGREGATES = {
  [TREE_CHAT_WS_METHODS.getTree]: "treeChat",
  [TREE_CHAT_WS_METHODS.postUserNode]: "treeChat",
  [TREE_CHAT_WS_METHODS.editUserNode]: "treeChat",
  [TREE_CHAT_WS_METHODS.deleteUserNode]: "treeChat",
  [TREE_CHAT_WS_METHODS.setReaction]: "treeChat",
  [TREE_CHAT_WS_METHODS.setDoneOverride]: "treeChat",
  [TREE_CHAT_WS_METHODS.expandConsolidated]: "treeChat",
  [TREE_CHAT_WS_METHODS.dispatchAction]: "treeChat",
  [TREE_CHAT_WS_METHODS.reportViewport]: "treeChat",
  [TREE_CHAT_WS_METHODS.subscribe]: "treeChat",
} as const;

export * from "./treeChatTopology.ts";
