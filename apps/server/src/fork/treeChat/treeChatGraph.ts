import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TreeNodeId } from "@t3tools/contracts/fork/treeChat";

export interface TreeChatGraphNode {
  readonly id: TreeNodeId;
  readonly parents: ReadonlyArray<TreeNodeId>;
  readonly editedFromId: TreeNodeId | null;
  readonly seq: number;
  readonly consolidatedById?: TreeNodeId | null | undefined;
}

export interface TreeChatGraphError {
  readonly code: "not_found" | "invalid_request";
  readonly message: string;
}

export interface RewiredTreeChatNode {
  readonly id: TreeNodeId;
  readonly parents: ReadonlyArray<TreeNodeId>;
  readonly editedFromId: TreeNodeId | null;
}

export type TreeChatGraphResult<T> =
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

function collectDescendantIds(
  nodes: ReadonlyArray<Pick<TreeChatGraphNode, "id" | "parents">>,
  rootId: TreeNodeId,
): Set<TreeNodeId> {
  const childrenByParent = new Map<TreeNodeId, Array<TreeNodeId>>();
  for (const node of nodes) {
    for (const parentId of node.parents) {
      const list = childrenByParent.get(parentId) ?? [];
      list.push(node.id);
      childrenByParent.set(parentId, list);
    }
  }
  const visited = new Set<TreeNodeId>([rootId]);
  const stack: Array<TreeNodeId> = [rootId];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const childId of childrenByParent.get(current) ?? []) {
      if (!visited.has(childId)) {
        visited.add(childId);
        stack.push(childId);
      }
    }
  }
  return visited;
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

    const descendants = collectDescendantIds(input.nodes, input.nodeId);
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
  parentsById: ReadonlyMap<TreeNodeId, ReadonlyArray<TreeNodeId>>,
  memo: Map<TreeNodeId, ReadonlyArray<TreeNodeId>>,
): ReadonlyArray<TreeNodeId> {
  const cached = memo.get(startDeletedId);
  if (cached !== undefined) return cached;

  const result: Array<TreeNodeId> = [];
  const seenResult = new Set<TreeNodeId>();
  const visitedDeleted = new Set<TreeNodeId>([startDeletedId]);
  const stack: Array<TreeNodeId> = [];
  const startParents = parentsById.get(startDeletedId) ?? [];
  for (let index = startParents.length - 1; index >= 0; index -= 1) {
    stack.push(startParents[index]!);
  }

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (!parentsById.has(current)) continue;
    if (!deletedSet.has(current)) {
      if (!seenResult.has(current)) {
        seenResult.add(current);
        result.push(current);
      }
      continue;
    }
    if (visitedDeleted.has(current)) continue;
    visitedDeleted.add(current);
    const cachedCurrent = memo.get(current);
    if (cachedCurrent !== undefined) {
      for (const ancestor of cachedCurrent) {
        if (!seenResult.has(ancestor)) {
          seenResult.add(ancestor);
          result.push(ancestor);
        }
      }
      continue;
    }
    const nextParents = parentsById.get(current) ?? [];
    for (let index = nextParents.length - 1; index >= 0; index -= 1) {
      stack.push(nextParents[index]!);
    }
  }

  memo.set(startDeletedId, result);
  return result;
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

  const ancestorMemo = new Map<TreeNodeId, ReadonlyArray<TreeNodeId>>();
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

    for (const parentId of node.parents) {
      if (!nodeById.has(parentId)) continue;
      if (!deletedSet.has(parentId)) {
        appendParent(parentId);
      } else if (!input.cascade) {
        const ancestors = collectNearestSurvivingAncestors(
          parentId,
          deletedSet,
          parentsById,
          ancestorMemo,
        );
        for (const ancestorId of ancestors) {
          appendParent(ancestorId);
        }
      }
    }

    const nextEditedFromId =
      node.editedFromId !== null && deletedSet.has(node.editedFromId) ? null : node.editedFromId;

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
