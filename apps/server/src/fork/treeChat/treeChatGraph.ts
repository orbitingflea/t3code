import {
  collectSubtreeReachableIds,
  getTreeNodeConsolidatedById,
} from "@t3tools/contracts/fork/treeChatTopology";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TreeChatNode, TreeNodeId } from "@t3tools/contracts/fork/treeChat";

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

interface RewiredTreeChatNode {
  readonly id: TreeNodeId;
  readonly parents: ReadonlyArray<TreeNodeId>;
  readonly editedFromId: TreeNodeId | null;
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
  readonly nodes: ReadonlyArray<Pick<TreeChatGraphNode, "id" | "parents">>;
  readonly parentIds?: ReadonlyArray<TreeNodeId> | undefined;
  readonly addParentIds?: ReadonlyArray<TreeNodeId> | undefined;
  readonly removeParentIds?: ReadonlyArray<TreeNodeId> | undefined;
}): TreeChatGraphResult<ReadonlyArray<TreeNodeId>> {
  if (
    input.parentIds !== undefined &&
    (input.addParentIds !== undefined || input.removeParentIds !== undefined)
  ) {
    return {
      ok: false,
      error: {
        code: "invalid_request",
        message: "Cannot combine parentIds with addParentIds or removeParentIds.",
      },
    };
  }

  const dedupedReplaceParents =
    input.parentIds === undefined ? undefined : [...new Set(input.parentIds)];
  const dedupedAddParents =
    input.addParentIds === undefined ? [] : [...new Set(input.addParentIds)];
  const dedupedRemoveParents =
    input.removeParentIds === undefined ? [] : [...new Set(input.removeParentIds)];

  const removeSet = new Set(dedupedRemoveParents);
  for (const parentId of dedupedAddParents) {
    if (removeSet.has(parentId)) {
      return {
        ok: false,
        error: {
          code: "invalid_request",
          message: `Card ${parentId} cannot appear in both addParentIds and removeParentIds.`,
        },
      };
    }
  }

  const parentsToValidate = dedupedReplaceParents ?? dedupedAddParents;
  if (parentsToValidate.length > 0) {
    for (const parentId of parentsToValidate) {
      if (parentId === input.nodeId) {
        return {
          ok: false,
          error: {
            code: "invalid_request",
            message: `Card ${input.nodeId} cannot link to itself as a parent.`,
          },
        };
      }
    }

    const existingIds = new Set(input.nodes.map((node) => node.id));
    for (const parentId of parentsToValidate) {
      if (!existingIds.has(parentId)) {
        return {
          ok: false,
          error: {
            code: "not_found",
            message: `Parent card ${parentId} was not found in thread ${input.threadId}.`,
          },
        };
      }
    }

    const descendants = new Set(collectSubtreeReachableIds(input.nodes, input.nodeId));
    for (const parentId of parentsToValidate) {
      if (descendants.has(parentId)) {
        return {
          ok: false,
          error: {
            code: "invalid_request",
            message: `Linking parent ${parentId} to ${input.nodeId} would create a cycle.`,
          },
        };
      }
    }
  }

  if (dedupedReplaceParents !== undefined) {
    return { ok: true, value: dedupedReplaceParents };
  }

  const remaining = input.existingParents.filter((parentId) => !removeSet.has(parentId));
  const remainingSet = new Set(remaining);
  const appended = dedupedAddParents.filter((parentId) => !remainingSet.has(parentId));
  return { ok: true, value: [...remaining, ...appended] };
}

function collectNearestSurvivingAncestors(
  startDeletedId: TreeNodeId,
  deletedSet: ReadonlySet<TreeNodeId>,
  spliceParentsById: ReadonlyMap<TreeNodeId, ReadonlyArray<TreeNodeId>>,
): ReadonlyArray<TreeNodeId> {
  const result: Array<TreeNodeId> = [];
  const seenResult = new Set<TreeNodeId>();
  const visitedDeleted = new Set<TreeNodeId>([startDeletedId]);
  const stack: Array<TreeNodeId> = [];
  const startParents = spliceParentsById.get(startDeletedId) ?? [];
  for (let index = startParents.length - 1; index >= 0; index -= 1) {
    stack.push(startParents[index]!);
  }

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (!spliceParentsById.has(current)) continue;
    if (!deletedSet.has(current)) {
      if (!seenResult.has(current)) {
        seenResult.add(current);
        result.push(current);
      }
      continue;
    }
    if (visitedDeleted.has(current)) continue;
    visitedDeleted.add(current);
    const nextParents = spliceParentsById.get(current) ?? [];
    for (let index = nextParents.length - 1; index >= 0; index -= 1) {
      stack.push(nextParents[index]!);
    }
  }

  return result;
}

function resolveRestoredSummaryRoot(
  startId: TreeNodeId,
  deletedSet: ReadonlySet<TreeNodeId>,
  nodeById: ReadonlyMap<TreeNodeId, TreeChatGraphNode>,
): TreeNodeId | null {
  let currentId: TreeNodeId | undefined = startId;
  const seen = new Set<TreeNodeId>();
  while (currentId !== undefined && !seen.has(currentId)) {
    seen.add(currentId);
    const node = nodeById.get(currentId);
    if (node === undefined) return null;
    if (!deletedSet.has(currentId)) return currentId;
    currentId = node.consolidatedFromIds?.[0];
  }
  return null;
}

export function planTreeChatDeletion(input: {
  readonly threadId: ThreadId;
  readonly targetIds: ReadonlyArray<TreeNodeId>;
  readonly cascade: boolean;
  readonly nodes: ReadonlyArray<TreeChatGraphNode>;
}): TreeChatGraphResult<{
  readonly deletedIds: ReadonlyArray<TreeNodeId>;
  readonly rewiredNodes: ReadonlyArray<RewiredTreeChatNode>;
}> {
  const dedupedTargetIds = [...new Set(input.targetIds)];
  if (dedupedTargetIds.length === 0) {
    return {
      ok: false,
      error: {
        code: "invalid_request",
        message: "Provide at least one card id to delete.",
      },
    };
  }

  const sortedNodes = [...input.nodes].toSorted((left, right) => left.seq - right.seq);
  const nodeById = new Map<TreeNodeId, TreeChatGraphNode>();
  for (const node of sortedNodes) {
    nodeById.set(node.id, node);
  }

  for (const targetId of dedupedTargetIds) {
    if (!nodeById.has(targetId)) {
      return {
        ok: false,
        error: {
          code: "not_found",
          message: `Tree Chat card ${targetId} was not found in thread ${input.threadId}.`,
        },
      };
    }
  }

  const parentsById = new Map<TreeNodeId, ReadonlyArray<TreeNodeId>>();
  for (const node of sortedNodes) {
    const validParents: Array<TreeNodeId> = [];
    const seen = new Set<TreeNodeId>();
    for (const parentId of node.parents) {
      if (parentId !== node.id && nodeById.has(parentId) && !seen.has(parentId)) {
        seen.add(parentId);
        validParents.push(parentId);
      }
    }
    parentsById.set(node.id, validParents);
  }

  const deletedSet = new Set<TreeNodeId>(dedupedTargetIds);

  if (input.cascade) {
    const childrenByParent = new Map<TreeNodeId, Array<TreeNodeId>>();
    const hiddenBySummary = new Map<TreeNodeId, Array<TreeNodeId>>();
    const remainingParents = new Map<TreeNodeId, number>();
    for (const node of sortedNodes) {
      const validParents = parentsById.get(node.id) ?? [];
      remainingParents.set(node.id, validParents.length);
      for (const parentId of validParents) {
        const children = childrenByParent.get(parentId) ?? [];
        children.push(node.id);
        childrenByParent.set(parentId, children);
      }
      if (node.consolidatedById) {
        const hidden = hiddenBySummary.get(node.consolidatedById) ?? [];
        hidden.push(node.id);
        hiddenBySummary.set(node.consolidatedById, hidden);
      }
    }

    const queue: Array<TreeNodeId> = [...dedupedTargetIds];
    let head = 0;
    while (head < queue.length) {
      const current = queue[head]!;
      head += 1;
      for (const hiddenId of hiddenBySummary.get(current) ?? []) {
        if (deletedSet.has(hiddenId)) continue;
        deletedSet.add(hiddenId);
        queue.push(hiddenId);
      }
      for (const childId of childrenByParent.get(current) ?? []) {
        if (deletedSet.has(childId)) continue;
        const nextCount = (remainingParents.get(childId) ?? 0) - 1;
        remainingParents.set(childId, nextCount);
        if (nextCount === 0) {
          deletedSet.add(childId);
          queue.push(childId);
        }
      }
    }
  }

  // Non-cascade deletion of a consolidated summary restores its hidden cards; splice follow-ups
  // onto the restored root instead of detaching them onto the summary's own parent.
  const spliceParentsById = new Map<TreeNodeId, ReadonlyArray<TreeNodeId>>();
  for (const node of sortedNodes) {
    const restoredRootId = !input.cascade ? node.consolidatedFromIds?.[0] : undefined;
    if (
      restoredRootId !== undefined &&
      restoredRootId !== node.id &&
      nodeById.has(restoredRootId)
    ) {
      spliceParentsById.set(node.id, [restoredRootId]);
    } else {
      spliceParentsById.set(node.id, parentsById.get(node.id) ?? []);
    }
  }

  const rewiredNodes: Array<RewiredTreeChatNode> = [];

  for (const node of sortedNodes) {
    if (deletedSet.has(node.id)) continue;

    const nextParents: Array<TreeNodeId> = [];
    const seenParent = new Set<TreeNodeId>();
    const appendParent = (parentId: TreeNodeId) => {
      if (parentId !== node.id && !seenParent.has(parentId)) {
        seenParent.add(parentId);
        nextParents.push(parentId);
      }
    };

    for (const parentId of parentsById.get(node.id) ?? []) {
      if (!deletedSet.has(parentId)) {
        appendParent(parentId);
      } else if (!input.cascade) {
        const ancestors = collectNearestSurvivingAncestors(parentId, deletedSet, spliceParentsById);
        for (const ancestorId of ancestors) {
          appendParent(ancestorId);
        }
      }
    }

    let nextEditedFromId = node.editedFromId;
    if (nextEditedFromId !== null && deletedSet.has(nextEditedFromId)) {
      const restoredRoot = !input.cascade
        ? resolveRestoredSummaryRoot(nextEditedFromId, deletedSet, nodeById)
        : null;
      nextEditedFromId = restoredRoot !== null && restoredRoot !== node.id ? restoredRoot : null;
    }

    if (!sameParentList(node.parents, nextParents) || nextEditedFromId !== node.editedFromId) {
      rewiredNodes.push({
        id: node.id,
        parents: nextParents,
        editedFromId: nextEditedFromId,
      });
    }
  }

  const deletedIds = sortedNodes.filter((node) => deletedSet.has(node.id)).map((node) => node.id);

  return {
    ok: true,
    value: {
      deletedIds,
      rewiredNodes,
    },
  };
}

export function selectNeighborhood(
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
  // Include hidden original sources (recursively) when focusing a consolidated summary card.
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
