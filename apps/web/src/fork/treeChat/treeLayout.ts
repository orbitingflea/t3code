import type { TreeChatNode, TreeNodeId } from "@t3tools/contracts";

export const TREE_CARD_WIDTH = 320;
const TREE_DEFAULT_CARD_HEIGHT = 128;
const TREE_HORIZONTAL_GAP = 36;
export const TREE_VERTICAL_GAP = 56;
const TREE_ROOT_GAP = 72;
const TREE_CANVAS_PADDING = 48;

export interface TreeLayoutOptions {
  readonly cardWidth?: number;
  readonly defaultCardHeight?: number;
  readonly horizontalGap?: number;
  readonly verticalGap?: number;
  readonly rootGap?: number;
  readonly padding?: number;
}

export interface TreeLayoutNode {
  readonly node: TreeChatNode;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly primaryParentId: TreeNodeId | null;
}

export interface TreeLayoutEdge {
  readonly id: string;
  readonly fromId: TreeNodeId;
  readonly toId: TreeNodeId;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly path: string;
}

export interface TreeLayoutBounds {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly width: number;
  readonly height: number;
}

export interface TreeLayoutResult {
  readonly nodes: ReadonlyArray<TreeLayoutNode>;
  readonly nodeById: ReadonlyMap<TreeNodeId, TreeLayoutNode>;
  readonly edges: ReadonlyArray<TreeLayoutEdge>;
  readonly bounds: TreeLayoutBounds;
}

/**
 * Orders siblings by `seq`, placing edit-siblings (`editedFromId`) immediately after the card
 * they edited so alternative edits read side-by-side.
 */
function orderSiblings(siblings: ReadonlyArray<TreeChatNode>): Array<TreeChatNode> {
  const bySeq = [...siblings].toSorted((left, right) => left.seq - right.seq);
  const siblingIds = new Set(bySeq.map((node) => node.id));
  const editsByOrigin = new Map<TreeNodeId, Array<TreeChatNode>>();
  const baseNodes: Array<TreeChatNode> = [];

  for (const node of bySeq) {
    if (node.editedFromId !== null && siblingIds.has(node.editedFromId)) {
      const list = editsByOrigin.get(node.editedFromId) ?? [];
      list.push(node);
      editsByOrigin.set(node.editedFromId, list);
    } else {
      baseNodes.push(node);
    }
  }

  const ordered: Array<TreeChatNode> = [];
  const emitted = new Set<TreeNodeId>();
  const appendWithEdits = (node: TreeChatNode) => {
    if (emitted.has(node.id)) return;
    emitted.add(node.id);
    ordered.push(node);
    const edits = editsByOrigin.get(node.id);
    if (edits !== undefined) {
      for (const edit of edits) {
        appendWithEdits(edit);
      }
    }
  };

  for (const node of baseNodes) {
    appendWithEdits(node);
  }
  for (const node of bySeq) {
    appendWithEdits(node);
  }
  return ordered;
}

function bezierEdgePath(x1: number, y1: number, x2: number, y2: number): string {
  const dy = Math.max(24, (y2 - y1) * 0.5);
  return `M ${x1} ${y1} C ${x1} ${y1 + dy}, ${x2} ${y2 - dy}, ${x2} ${y2}`;
}

/**
 * Pure deterministic top-down tidy tree layout for a forest of 0+ roots with dynamic per-card
 * measured heights and support for multi-parent merge nodes. Guarantees zero bounding-box overlap.
 */
export function computeTreeLayout(
  nodes: ReadonlyArray<TreeChatNode>,
  heightsById: Readonly<Record<string, number>> = {},
  options?: TreeLayoutOptions,
): TreeLayoutResult {
  const cardWidth = options?.cardWidth ?? TREE_CARD_WIDTH;
  const defaultCardHeight = options?.defaultCardHeight ?? TREE_DEFAULT_CARD_HEIGHT;
  const horizontalGap = options?.horizontalGap ?? TREE_HORIZONTAL_GAP;
  const verticalGap = options?.verticalGap ?? TREE_VERTICAL_GAP;
  const rootGap = options?.rootGap ?? TREE_ROOT_GAP;
  const padding = options?.padding ?? TREE_CANVAS_PADDING;

  if (nodes.length === 0) {
    return {
      nodes: [],
      nodeById: new Map(),
      edges: [],
      bounds: { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 },
    };
  }

  const sortedNodes = [...nodes].toSorted((left, right) => left.seq - right.seq);
  const byId = new Map<TreeNodeId, TreeChatNode>();
  for (const node of sortedNodes) {
    byId.set(node.id, node);
  }

  const heightOf = (id: TreeNodeId): number => {
    const measured = heightsById[id];
    return typeof measured === "number" && Number.isFinite(measured) && measured > 0
      ? measured
      : defaultCardHeight;
  };

  // Build spanning forest: each node attaches to its first existing parent for horizontal layout,
  // avoiding cycles even if corrupted data appears.
  const primaryParent = new Map<TreeNodeId, TreeNodeId | null>();
  const childrenByParent = new Map<TreeNodeId, Array<TreeChatNode>>();
  const roots: Array<TreeChatNode> = [];

  const createsCycle = (childId: TreeNodeId, candidateParentId: TreeNodeId): boolean => {
    let cursor: TreeNodeId | null | undefined = candidateParentId;
    const visited = new Set<TreeNodeId>();
    while (cursor !== null && cursor !== undefined) {
      if (cursor === childId) return true;
      if (visited.has(cursor)) return false;
      visited.add(cursor);
      cursor = primaryParent.get(cursor);
    }
    return false;
  };

  for (const node of sortedNodes) {
    let chosen: TreeNodeId | null = null;
    for (const parentId of node.parents) {
      if (byId.has(parentId) && !createsCycle(node.id, parentId)) {
        chosen = parentId;
        break;
      }
    }
    primaryParent.set(node.id, chosen);
    if (chosen === null) {
      roots.push(node);
    } else {
      const list = childrenByParent.get(chosen) ?? [];
      list.push(node);
      childrenByParent.set(chosen, list);
    }
  }

  const orderedRoots = orderSiblings(roots);
  const orderedChildren = new Map<TreeNodeId, ReadonlyArray<TreeChatNode>>();
  for (const [parentId, children] of childrenByParent) {
    orderedChildren.set(parentId, orderSiblings(children));
  }

  // Bottom-up subtree widths guarantee zero horizontal overlap between sibling subtrees.
  const subtreeWidth = new Map<TreeNodeId, number>();
  const measureSubtree = (nodeId: TreeNodeId): number => {
    const existing = subtreeWidth.get(nodeId);
    if (existing !== undefined) return existing;
    const children = orderedChildren.get(nodeId) ?? [];
    if (children.length === 0) {
      subtreeWidth.set(nodeId, cardWidth);
      return cardWidth;
    }
    let childrenSpan = 0;
    for (let index = 0; index < children.length; index += 1) {
      const child = children[index]!;
      childrenSpan += measureSubtree(child.id);
      if (index > 0) childrenSpan += horizontalGap;
    }
    const width = Math.max(cardWidth, childrenSpan);
    subtreeWidth.set(nodeId, width);
    return width;
  };

  for (const root of orderedRoots) {
    measureSubtree(root.id);
  }

  // Top-down X assignment: center each parent over its children span.
  const xById = new Map<TreeNodeId, number>();
  const assignX = (nodeId: TreeNodeId, leftEdge: number) => {
    const width = subtreeWidth.get(nodeId) ?? cardWidth;
    xById.set(nodeId, leftEdge + (width - cardWidth) / 2);

    const children = orderedChildren.get(nodeId) ?? [];
    if (children.length === 0) return;

    let childrenSpan = 0;
    for (let index = 0; index < children.length; index += 1) {
      childrenSpan += subtreeWidth.get(children[index]!.id) ?? cardWidth;
      if (index > 0) childrenSpan += horizontalGap;
    }
    let cursorX = leftEdge + (width - childrenSpan) / 2;
    for (const child of children) {
      const childSpan = subtreeWidth.get(child.id) ?? cardWidth;
      assignX(child.id, cursorX);
      cursorX += childSpan + horizontalGap;
    }
  };

  let rootCursorX = padding;
  for (let index = 0; index < orderedRoots.length; index += 1) {
    const root = orderedRoots[index]!;
    const rootSpan = subtreeWidth.get(root.id) ?? cardWidth;
    assignX(root.id, rootCursorX);
    rootCursorX += rootSpan + rootGap;
  }

  // Top-down Y assignment in topological (seq) order so multi-parent nodes always sit below
  // every parent with at least `verticalGap` clearance.
  const yById = new Map<TreeNodeId, number>();
  const resolveY = (nodeId: TreeNodeId, visiting: Set<TreeNodeId>): number => {
    const cached = yById.get(nodeId);
    if (cached !== undefined) return cached;
    if (visiting.has(nodeId)) return padding;
    visiting.add(nodeId);

    const node = byId.get(nodeId);
    let y = padding;
    if (node !== undefined) {
      for (const parentId of node.parents) {
        if (!byId.has(parentId)) continue;
        const parentY = resolveY(parentId, visiting);
        const candidateY = parentY + heightOf(parentId) + verticalGap;
        if (candidateY > y) y = candidateY;
      }
    }
    visiting.delete(nodeId);
    yById.set(nodeId, y);
    return y;
  };

  for (const node of sortedNodes) {
    resolveY(node.id, new Set());
  }

  const layoutNodes: Array<TreeLayoutNode> = [];
  const nodeById = new Map<TreeNodeId, TreeLayoutNode>();

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const node of sortedNodes) {
    const x = Math.round(xById.get(node.id) ?? padding);
    const y = Math.round(yById.get(node.id) ?? padding);
    const height = Math.round(heightOf(node.id));
    const placed: TreeLayoutNode = {
      node,
      x,
      y,
      width: cardWidth,
      height,
      primaryParentId: primaryParent.get(node.id) ?? null,
    };
    layoutNodes.push(placed);
    nodeById.set(node.id, placed);

    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x + cardWidth > maxX) maxX = x + cardWidth;
    if (y + height > maxY) maxY = y + height;
  }

  const edges: Array<TreeLayoutEdge> = [];
  for (const placed of layoutNodes) {
    for (const parentId of placed.node.parents) {
      const parent = nodeById.get(parentId);
      if (parent === undefined) continue;
      const x1 = parent.x + parent.width / 2;
      const y1 = parent.y + parent.height;
      const x2 = placed.x + placed.width / 2;
      const y2 = placed.y;
      edges.push({
        id: `${parent.node.id}->${placed.node.id}`,
        fromId: parent.node.id,
        toId: placed.node.id,
        x1,
        y1,
        x2,
        y2,
        path: bezierEdgePath(x1, y1, x2, y2),
      });
    }
  }

  return {
    nodes: layoutNodes,
    nodeById,
    edges,
    bounds: {
      minX: Number.isFinite(minX) ? minX : 0,
      minY: Number.isFinite(minY) ? minY : 0,
      maxX: Number.isFinite(maxX) ? maxX : 0,
      maxY: Number.isFinite(maxY) ? maxY : 0,
      width: Number.isFinite(maxX - minX) ? maxX - minX : 0,
      height: Number.isFinite(maxY - minY) ? maxY - minY : 0,
    },
  };
}
