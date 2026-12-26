import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  TREE_CHAT_WS_METHODS,
  type TreeChatSnapshot,
  type TreeChatStreamEvent,
} from "@t3tools/contracts/fork/treeChat";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Stream from "effect/Stream";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";

export function applyTreeChatStreamEvent(
  current: TreeChatSnapshot | null,
  event: TreeChatStreamEvent,
): TreeChatSnapshot | null {
  if (event.type === "snapshot") {
    return event.snapshot;
  }
  if (current === null) {
    return null;
  }
  if (event.type === "nodes.deleted") {
    const deletedSet = new Set(event.deletedIds);
    const updatedById = new Map(event.updatedNodes.map((node) => [node.id, node] as const));
    const nextNodes = [];
    const seen = new Set<string>();
    for (const existing of current.nodes) {
      if (deletedSet.has(existing.id)) continue;
      const replacement = updatedById.get(existing.id) ?? existing;
      nextNodes.push(replacement);
      seen.add(replacement.id);
    }
    for (const updated of event.updatedNodes) {
      if (!deletedSet.has(updated.id) && !seen.has(updated.id)) {
        nextNodes.push(updated);
      }
    }
    return {
      ...current,
      nodes: nextNodes.toSorted((left, right) => left.seq - right.seq),
      latestSeq: Math.max(current.latestSeq, event.latestSeq),
    };
  }
  if (event.type === "node.updated") {
    const exists = current.nodes.some((existing) => existing.id === event.node.id);
    const nextNodes = exists
      ? current.nodes.map((existing) => (existing.id === event.node.id ? event.node : existing))
      : [...current.nodes, event.node].toSorted((left, right) => left.seq - right.seq);
    return {
      ...current,
      nodes: nextNodes,
      latestSeq: Math.max(current.latestSeq, event.latestSeq),
    };
  }
  if (current.nodes.some((existing) => existing.id === event.node.id)) {
    return current.latestSeq >= event.latestSeq
      ? current
      : { ...current, latestSeq: event.latestSeq };
  }
  return {
    ...current,
    nodes: [...current.nodes, event.node].toSorted((left, right) => left.seq - right.seq),
    latestSeq: Math.max(current.latestSeq, event.latestSeq),
  };
}

export const treeChatSubscriptionAtom = createEnvironmentRpcSubscriptionAtomFamily(
  connectionAtomRuntime,
  {
    label: "environment-data:tree-chat-stream",
    tag: TREE_CHAT_WS_METHODS.subscribe,
    idleTtlMs: 30_000,
    transform: (stream) =>
      stream.pipe(
        Stream.scan((): TreeChatSnapshot | null => null, applyTreeChatStreamEvent),
        Stream.filter((snapshot): snapshot is TreeChatSnapshot => snapshot !== null),
      ),
  },
);

type TreeChatUnaryMethod = Exclude<
  (typeof TREE_CHAT_WS_METHODS)[keyof typeof TREE_CHAT_WS_METHODS],
  typeof TREE_CHAT_WS_METHODS.subscribe
>;

function createTreeChatRpc<TTag extends TreeChatUnaryMethod>(label: string, tag: TTag) {
  const command = createEnvironmentRpcCommand(connectionAtomRuntime, { label, tag });
  type Payload = Parameters<typeof command.run>[1];
  const run = (environmentId: EnvironmentId, input: Payload["input"]) =>
    runAtomCommand(appAtomRegistry, command, { environmentId, input }, { reportFailure: false });
  return { command, run } as const;
}

const postUserNodeRpc = createTreeChatRpc(
  "fork:tree-chat:post-user-node",
  TREE_CHAT_WS_METHODS.postUserNode,
);
export const postTreeChatUserNodeCommand = postUserNodeRpc.command;
export const postTreeChatUserNode = postUserNodeRpc.run;

export const editTreeChatUserNode = createTreeChatRpc(
  "fork:tree-chat:edit-user-node",
  TREE_CHAT_WS_METHODS.editUserNode,
).run;

export const setTreeChatReaction = createTreeChatRpc(
  "fork:tree-chat:set-reaction",
  TREE_CHAT_WS_METHODS.setReaction,
).run;

export const setTreeChatDoneOverride = createTreeChatRpc(
  "fork:tree-chat:set-done-override",
  TREE_CHAT_WS_METHODS.setDoneOverride,
).run;

export const deleteTreeChatUserNode = createTreeChatRpc(
  "fork:tree-chat:delete-user-node",
  TREE_CHAT_WS_METHODS.deleteUserNode,
).run;

export const expandTreeChatConsolidated = createTreeChatRpc(
  "fork:tree-chat:expand-consolidated",
  TREE_CHAT_WS_METHODS.expandConsolidated,
).run;

export const dispatchTreeChatAction = createTreeChatRpc(
  "fork:tree-chat:dispatch-action",
  TREE_CHAT_WS_METHODS.dispatchAction,
).run;

export const reportTreeChatViewport = createTreeChatRpc(
  "fork:tree-chat:report-viewport",
  TREE_CHAT_WS_METHODS.reportViewport,
).run;

const EMPTY_RESULT_ATOM = Atom.make<AsyncResult.AsyncResult<TreeChatSnapshot, unknown>>(
  AsyncResult.initial(),
);

export function useTreeChatSnapshot(
  threadRef: ScopedThreadRef | null,
  enabled: boolean,
): AsyncResult.AsyncResult<TreeChatSnapshot, unknown> {
  const atom =
    enabled && threadRef !== null
      ? treeChatSubscriptionAtom({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        })
      : EMPTY_RESULT_ATOM;
  return useAtomValue(atom);
}
