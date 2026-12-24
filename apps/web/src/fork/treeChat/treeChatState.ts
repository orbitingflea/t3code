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
  type TreeChatDeleteUserNodeInput,
  type TreeChatDispatchActionInput,
  type TreeChatEditUserNodeInput,
  type TreeChatExpandConsolidatedInput,
  type TreeChatPostUserNodeInput,
  type TreeChatReportViewportInput,
  type TreeChatSetDoneOverrideInput,
  type TreeChatSetReactionInput,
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
  if (event.type === "nodes.deleted") {
    if (current === null) {
      return {
        threadId: event.threadId,
        nodes: [...event.updatedNodes].toSorted((left, right) => left.seq - right.seq),
        compactions: [],
        latestSeq: event.latestSeq,
      };
    }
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
  if (current === null) {
    return {
      threadId: event.threadId,
      nodes: [event.node],
      compactions: [],
      latestSeq: event.latestSeq,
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

export const postTreeChatUserNodeCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "fork:tree-chat:post-user-node",
  tag: TREE_CHAT_WS_METHODS.postUserNode,
});

export function postTreeChatUserNode(
  environmentId: EnvironmentId,
  input: TreeChatPostUserNodeInput,
) {
  return runAtomCommand(
    appAtomRegistry,
    postTreeChatUserNodeCommand,
    { environmentId, input },
    { reportFailure: false },
  );
}

export const editTreeChatUserNodeCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "fork:tree-chat:edit-user-node",
  tag: TREE_CHAT_WS_METHODS.editUserNode,
});

export function editTreeChatUserNode(
  environmentId: EnvironmentId,
  input: TreeChatEditUserNodeInput,
) {
  return runAtomCommand(
    appAtomRegistry,
    editTreeChatUserNodeCommand,
    { environmentId, input },
    { reportFailure: false },
  );
}

export const setTreeChatReactionCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "fork:tree-chat:set-reaction",
  tag: TREE_CHAT_WS_METHODS.setReaction,
});

export function setTreeChatReaction(environmentId: EnvironmentId, input: TreeChatSetReactionInput) {
  return runAtomCommand(
    appAtomRegistry,
    setTreeChatReactionCommand,
    { environmentId, input },
    { reportFailure: false },
  );
}

export const setTreeChatDoneOverrideCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "fork:tree-chat:set-done-override",
  tag: TREE_CHAT_WS_METHODS.setDoneOverride,
});

export function setTreeChatDoneOverride(
  environmentId: EnvironmentId,
  input: TreeChatSetDoneOverrideInput,
) {
  return runAtomCommand(
    appAtomRegistry,
    setTreeChatDoneOverrideCommand,
    { environmentId, input },
    { reportFailure: false },
  );
}

const deleteTreeChatUserNodeCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "fork:tree-chat:delete-user-node",
  tag: TREE_CHAT_WS_METHODS.deleteUserNode,
});

export function deleteTreeChatUserNode(
  environmentId: EnvironmentId,
  input: TreeChatDeleteUserNodeInput,
) {
  return runAtomCommand(
    appAtomRegistry,
    deleteTreeChatUserNodeCommand,
    { environmentId, input },
    { reportFailure: false },
  );
}

const expandTreeChatConsolidatedCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "fork:tree-chat:expand-consolidated",
  tag: TREE_CHAT_WS_METHODS.expandConsolidated,
});

export function expandTreeChatConsolidated(
  environmentId: EnvironmentId,
  input: TreeChatExpandConsolidatedInput,
) {
  return runAtomCommand(
    appAtomRegistry,
    expandTreeChatConsolidatedCommand,
    { environmentId, input },
    { reportFailure: false },
  );
}

const dispatchTreeChatActionCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "fork:tree-chat:dispatch-action",
  tag: TREE_CHAT_WS_METHODS.dispatchAction,
});

export function dispatchTreeChatAction(
  environmentId: EnvironmentId,
  input: TreeChatDispatchActionInput,
) {
  return runAtomCommand(
    appAtomRegistry,
    dispatchTreeChatActionCommand,
    { environmentId, input },
    { reportFailure: false },
  );
}

const reportTreeChatViewportCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "fork:tree-chat:report-viewport",
  tag: TREE_CHAT_WS_METHODS.reportViewport,
});

export function reportTreeChatViewport(
  environmentId: EnvironmentId,
  input: TreeChatReportViewportInput,
) {
  return runAtomCommand(
    appAtomRegistry,
    reportTreeChatViewportCommand,
    { environmentId, input },
    { reportFailure: false },
  );
}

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
