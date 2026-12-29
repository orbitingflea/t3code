import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TreeNodeId } from "@t3tools/contracts/fork/treeChat";
import {
  planConsolidationCore,
  planDeletionCore,
  planExpansionCore,
  resolveEditedParentsCore,
  type FullNodeUpdate,
  type RewiredNodeUpdate,
} from "@t3tools/tree-chat-graph";

export interface TreeChatGraphNode {
  readonly id: TreeNodeId;
  readonly parents: ReadonlyArray<TreeNodeId>;
  readonly editedFromId: TreeNodeId | null;
  readonly seq: number;
  readonly consolidatedById?: TreeNodeId | null | undefined;
  readonly consolidatedFromIds?: ReadonlyArray<TreeNodeId> | undefined;
}

interface TreeChatGraphError {
  readonly code: "not_found" | "invalid_request";
  readonly message: string;
}

type TreeChatGraphResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: TreeChatGraphError };

export function sameParentList(
  left: ReadonlyArray<TreeNodeId>,
  right: ReadonlyArray<TreeNodeId>,
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

export function resolveEditedParents(input: {
  readonly threadId: ThreadId;
  readonly nodeId: TreeNodeId;
  readonly existingParents: ReadonlyArray<TreeNodeId>;
  readonly nodes: ReadonlyArray<Pick<TreeChatGraphNode, "id" | "parents" | "consolidatedById">>;
  readonly parentIds?: ReadonlyArray<TreeNodeId> | undefined;
  readonly addParentIds?: ReadonlyArray<TreeNodeId> | undefined;
  readonly removeParentIds?: ReadonlyArray<TreeNodeId> | undefined;
}): TreeChatGraphResult<ReadonlyArray<TreeNodeId>> {
  const result = resolveEditedParentsCore({
    nodeId: input.nodeId,
    existingParents: input.existingParents,
    nodes: input.nodes,
    parentIds: input.parentIds,
    addParentIds: input.addParentIds,
    removeParentIds: input.removeParentIds,
  });
  if (result.ok) return result;
  switch (result.error.code) {
    case "conflict":
      return {
        ok: false,
        error: {
          code: "invalid_request",
          message: "Cannot combine parentIds with addParentIds or removeParentIds.",
        },
      };
    case "overlap":
      return {
        ok: false,
        error: {
          code: "invalid_request",
          message: `Card ${result.error.id} cannot appear in both addParentIds and removeParentIds.`,
        },
      };
    case "self":
      return {
        ok: false,
        error: {
          code: "invalid_request",
          message: `Card ${input.nodeId} cannot link to itself as a parent.`,
        },
      };
    case "missing":
      return {
        ok: false,
        error: {
          code: "not_found",
          message: `Parent card ${result.error.id} was not found in thread ${input.threadId}.`,
        },
      };
    case "cycle":
      return {
        ok: false,
        error: {
          code: "invalid_request",
          message: `Linking parent ${result.error.id} to ${input.nodeId} would create a cycle.`,
        },
      };
  }
}

export function planTreeChatDeletionWithMetadata(input: {
  readonly threadId: ThreadId;
  readonly targetIds: ReadonlyArray<TreeNodeId>;
  readonly cascade: boolean;
  readonly nodes: ReadonlyArray<TreeChatGraphNode>;
}): TreeChatGraphResult<{
  readonly deletedIds: ReadonlyArray<TreeNodeId>;
  readonly rewiredNodes: ReadonlyArray<RewiredNodeUpdate<TreeNodeId>>;
  readonly updatedNodes: ReadonlyArray<FullNodeUpdate<TreeNodeId>>;
}> {
  const result = planDeletionCore({
    targetIds: input.targetIds,
    cascade: input.cascade,
    nodes: input.nodes,
  });
  if (result.ok) return result;
  if (result.error.code === "empty") {
    return {
      ok: false,
      error: {
        code: "invalid_request",
        message: "Provide at least one card id to delete.",
      },
    };
  }
  return {
    ok: false,
    error: {
      code: "not_found",
      message: `Tree Chat card ${result.error.id} was not found in thread ${input.threadId}.`,
    },
  };
}

export function planTreeChatDeletion(input: {
  readonly threadId: ThreadId;
  readonly targetIds: ReadonlyArray<TreeNodeId>;
  readonly cascade: boolean;
  readonly nodes: ReadonlyArray<TreeChatGraphNode>;
}): TreeChatGraphResult<{
  readonly deletedIds: ReadonlyArray<TreeNodeId>;
  readonly rewiredNodes: ReadonlyArray<RewiredNodeUpdate<TreeNodeId>>;
}> {
  const result = planTreeChatDeletionWithMetadata(input);
  if (!result.ok) return result;
  return {
    ok: true,
    value: {
      deletedIds: result.value.deletedIds,
      rewiredNodes: result.value.rewiredNodes,
    },
  };
}

export function planTreeChatConsolidation(input: {
  readonly threadId: ThreadId;
  readonly rootNodeId: TreeNodeId;
  readonly nodes: ReadonlyArray<
    Pick<TreeChatGraphNode, "id" | "parents" | "seq" | "consolidatedById">
  >;
}): TreeChatGraphResult<{
  readonly summaryParents: ReadonlyArray<TreeNodeId>;
  readonly hiddenIds: ReadonlyArray<TreeNodeId>;
}> {
  const result = planConsolidationCore({
    rootNodeId: input.rootNodeId,
    nodes: input.nodes,
  });
  if (result.ok) return result;
  switch (result.error.code) {
    case "not_found":
      return {
        ok: false,
        error: {
          code: "not_found",
          message: `Tree Chat card ${input.rootNodeId} was not found in thread ${input.threadId}.`,
        },
      };
    case "already_consolidated":
      return {
        ok: false,
        error: {
          code: "invalid_request",
          message: `Tree Chat card ${input.rootNodeId} is already inside a consolidated subtree.`,
        },
      };
    case "no_exclusive_descendants":
      return {
        ok: false,
        error: {
          code: "invalid_request",
          message: `Card ${input.rootNodeId} has no visible exclusive descendants to consolidate.`,
        },
      };
  }
}

export function planTreeChatExpansion(input: {
  readonly threadId: ThreadId;
  readonly nodeId: TreeNodeId;
  readonly nodes: ReadonlyArray<TreeChatGraphNode>;
}): TreeChatGraphResult<{
  readonly restoredIds: ReadonlyArray<TreeNodeId>;
  readonly updatedNodes: ReadonlyArray<FullNodeUpdate<TreeNodeId>>;
}> {
  const result = planExpansionCore({
    nodeId: input.nodeId,
    nodes: input.nodes,
  });
  if (result.ok) return result;
  switch (result.error.code) {
    case "not_found":
      return {
        ok: false,
        error: {
          code: "not_found",
          message: `Tree Chat card ${input.nodeId} was not found in thread ${input.threadId}.`,
        },
      };
    case "nested":
      return {
        ok: false,
        error: {
          code: "invalid_request",
          message: `Expand the outer consolidated card ${result.error.outerId} before expanding ${input.nodeId}.`,
        },
      };
    case "not_consolidated":
      return {
        ok: false,
        error: {
          code: "invalid_request",
          message: `Tree Chat card ${input.nodeId} is not a consolidated subtree.`,
        },
      };
  }
}
