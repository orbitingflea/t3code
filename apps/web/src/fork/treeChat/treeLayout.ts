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
 * they edited so alternative edits read side-by-side. Uses an explicit stack to avoid recursion
 * limits on deep edit chains.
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
  const appendIterative = (start: TreeChatNode) => {
    const stack: Array<TreeChatNode> = [start];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (emitted.has(current.id)) continue;
      emitted.add(current.id);
      ordered.push(current);
      const edits = editsByOrigin.get(current.id);
      if (edits !== undefined) {
        for (let index = edits.length - 1; index >= 0; index -= 1) {
          stack.push(edits[index]!);
        }
      }
    }
  };

  for (const node of baseNodes) {
    appendIterative(node);
  }
  for (const node of bySeq) {
    appendIterative(node);
  }
  return ordered;
}

function bezierEdgePath(x1: number, y1: number, x2: number, y2: number): string {
  const dy = Math.max(24, (y2 - y1) * 0.5);
  return `M ${x1} ${y1} C ${x1} ${y1 + dy}, ${x2} ${y2 - dy}, ${x2} ${y2}`;
}

function roundedOrthogonalPath(
  points: ReadonlyArray<{ readonly x: number; readonly y: number }>,
): string {
  if (points.length < 2) return "";
  const first = points[0]!;
  let d = `M ${first.x} ${first.y}`;
  for (let i = 1; i < points.length - 1; i += 1) {
    const prev = points[i - 1]!;
    const curr = points[i]!;
    const next = points[i + 1]!;
    const dx1 = curr.x - prev.x;
    const dy1 = curr.y - prev.y;
    const dx2 = next.x - curr.x;
    const dy2 = next.y - curr.y;
    const len1 = Math.hypot(dx1, dy1);
    const len2 = Math.hypot(dx2, dy2);
    if (len1 < 0.5 || len2 < 0.5) continue;
    const radius = Math.min(12, len1 * 0.4, len2 * 0.4);
    const p1x = Math.round((curr.x - (dx1 / len1) * radius) * 10) / 10;
    const p1y = Math.round((curr.y - (dy1 / len1) * radius) * 10) / 10;
    const p2x = Math.round((curr.x + (dx2 / len2) * radius) * 10) / 10;
    const p2y = Math.round((curr.y + (dy2 / len2) * radius) * 10) / 10;
    d += ` L ${p1x} ${p1y} Q ${curr.x} ${curr.y} ${p2x} ${p2y}`;
  }
  const last = points[points.length - 1]!;
  d += ` L ${last.x} ${last.y}`;
  return d;
}

function segmentIntersectsBox(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  box: {
    readonly minX: number;
    readonly maxX: number;
    readonly minY: number;
    readonly maxY: number;
  },
): boolean {
  // Liang-Barsky line segment vs axis-aligned box test.
  let t0 = 0;
  let t1 = 1;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const checks: ReadonlyArray<readonly [number, number]> = [
    [-dx, x1 - box.minX],
    [dx, box.maxX - x1],
    [-dy, y1 - box.minY],
    [dy, box.maxY - y1],
  ];
  for (const [p, q] of checks) {
    if (p === 0) {
      if (q < 0) return false;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
    }
  }
  return t0 <= t1;
}

function bezierCrossesAnyObstacle(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  obstacles: ReadonlyArray<TreeLayoutNode>,
): boolean {
  if (obstacles.length === 0) return false;
  const dy = Math.max(24, (y2 - y1) * 0.5);
  const cy1 = y1 + dy;
  const cy2 = y2 - dy;
  const steps = 16;
  let prevX = x1;
  let prevY = y1;
  for (let step = 1; step <= steps; step += 1) {
    const t = step / steps;
    const mt = 1 - t;
    const x = mt * mt * mt * x1 + 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t * t * t * x2;
    const y = mt * mt * mt * y1 + 3 * mt * mt * t * cy1 + 3 * mt * t * t * cy2 + t * t * t * y2;
    for (const obs of obstacles) {
      if (
        segmentIntersectsBox(prevX, prevY, x, y, {
          minX: obs.x - 4,
          maxX: obs.x + obs.width + 4,
          minY: obs.y - 4,
          maxY: obs.y + obs.height + 4,
        })
      ) {
        return true;
      }
    }
    prevX = x;
    prevY = y;
  }
  return false;
}

function routeEdgePath(
  parent: TreeLayoutNode,
  placed: TreeLayoutNode,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  allNodes: ReadonlyArray<TreeLayoutNode>,
  horizontalGap: number,
  verticalGap: number,
): string {
  const minX = Math.min(x1, x2) - 8;
  const maxX = Math.max(x1, x2) + 8;
  const minY = Math.min(y1, y2);
  const maxY = Math.max(y1, y2);

  const obstacles: Array<TreeLayoutNode> = [];
  for (const candidate of allNodes) {
    if (candidate.node.id === parent.node.id || candidate.node.id === placed.node.id) continue;
    if (candidate.y + candidate.height <= minY || candidate.y >= maxY) continue;
    if (candidate.x + candidate.width <= minX || candidate.x >= maxX) continue;
    obstacles.push(candidate);
  }

  if (!bezierCrossesAnyObstacle(x1, y1, x2, y2, obstacles)) {
    return bezierEdgePath(x1, y1, x2, y2);
  }

  // Route through clear inter-card gutters: drop below parent, travel vertically through a clear
  // corridor beside obstacles, then cross horizontally in the clear gutter just above `placed`.
  const stubY = Math.round(y1 + Math.min(18, verticalGap * 0.32));
  const channelY = Math.round(y2 - Math.min(22, verticalGap * 0.42));

  const verticalClear = (corridorX: number): boolean => {
    for (const candidate of allNodes) {
      if (candidate.node.id === parent.node.id || candidate.node.id === placed.node.id) continue;
      if (candidate.y + candidate.height <= stubY || candidate.y >= channelY) continue;
      if (corridorX >= candidate.x - 4 && corridorX <= candidate.x + candidate.width + 4) {
        return false;
      }
    }
    return true;
  };

  let corridorX = x1;
  if (!verticalClear(corridorX)) {
    const dir = x2 < x1 ? -1 : 1;
    const candidates = [
      dir < 0 ? parent.x - horizontalGap / 2 : parent.x + parent.width + horizontalGap / 2,
      dir < 0 ? parent.x + parent.width + horizontalGap / 2 : parent.x - horizontalGap / 2,
    ];
    for (const obs of obstacles) {
      candidates.push(obs.x - horizontalGap / 2, obs.x + obs.width + horizontalGap / 2);
    }
    let bestX = candidates[0]!;
    let bestCost = Number.POSITIVE_INFINITY;
    for (const candidateX of candidates) {
      if (!verticalClear(candidateX)) continue;
      const cost = Math.abs(candidateX - x1) + Math.abs(candidateX - x2) * 0.25;
      if (cost < bestCost) {
        bestCost = cost;
        bestX = candidateX;
      }
    }
    corridorX = Math.round(bestX);
  }

  if (corridorX === x1) {
    return roundedOrthogonalPath([
      { x: x1, y: y1 },
      { x: x1, y: channelY },
      { x: x2, y: channelY },
      { x: x2, y: y2 },
    ]);
  }

  return roundedOrthogonalPath([
    { x: x1, y: y1 },
    { x: x1, y: stubY },
    { x: corridorX, y: stubY },
    { x: corridorX, y: channelY },
    { x: x2, y: channelY },
    { x: x2, y: y2 },
  ]);
}

/**
 * Pure deterministic top-down tidy tree layout for a forest of 0+ roots with dynamic per-card
 * measured heights and support for multi-parent merge nodes. Guarantees zero bounding-box overlap
 * and runs fully iteratively so arbitrarily deep chains never overflow the call stack.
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

  // Disjoint-set union checks cycle creation in O(alpha(N)) amortized time while building the
  // spanning forest (every node attaches to at most one primary parent).
  const ufParent = new Map<TreeNodeId, TreeNodeId>();
  const ufRank = new Map<TreeNodeId, number>();
  const ufFind = (id: TreeNodeId): TreeNodeId => {
    let root = id;
    while (true) {
      const next = ufParent.get(root);
      if (next === undefined || next === root) break;
      root = next;
    }
    let cursor = id;
    while (cursor !== root) {
      const next = ufParent.get(cursor)!;
      ufParent.set(cursor, root);
      cursor = next;
    }
    return root;
  };
  const ufUnion = (a: TreeNodeId, b: TreeNodeId) => {
    const rootA = ufFind(a);
    const rootB = ufFind(b);
    if (rootA === rootB) return;
    const rankA = ufRank.get(rootA) ?? 0;
    const rankB = ufRank.get(rootB) ?? 0;
    if (rankA < rankB) {
      ufParent.set(rootA, rootB);
    } else if (rankA > rankB) {
      ufParent.set(rootB, rootA);
    } else {
      ufParent.set(rootB, rootA);
      ufRank.set(rootA, rankA + 1);
    }
  };

  const primaryParent = new Map<TreeNodeId, TreeNodeId | null>();
  const childrenByParent = new Map<TreeNodeId, Array<TreeChatNode>>();
  const roots: Array<TreeChatNode> = [];

  for (const node of sortedNodes) {
    let chosen: TreeNodeId | null = null;
    for (const parentId of node.parents) {
      if (parentId !== node.id && byId.has(parentId) && ufFind(node.id) !== ufFind(parentId)) {
        chosen = parentId;
        break;
      }
    }
    primaryParent.set(node.id, chosen);
    if (chosen === null) {
      roots.push(node);
    } else {
      ufUnion(node.id, chosen);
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

  // Iterative post-order bottom-up subtree widths guarantee zero horizontal overlap.
  const subtreeWidth = new Map<TreeNodeId, number>();
  const postOrderStack: Array<{ readonly id: TreeNodeId; readonly expanded: boolean }> = [];
  for (let index = orderedRoots.length - 1; index >= 0; index -= 1) {
    postOrderStack.push({ id: orderedRoots[index]!.id, expanded: false });
  }
  while (postOrderStack.length > 0) {
    const frame = postOrderStack.pop()!;
    if (subtreeWidth.has(frame.id)) continue;
    const children = orderedChildren.get(frame.id) ?? [];
    if (!frame.expanded && children.length > 0) {
      postOrderStack.push({ id: frame.id, expanded: true });
      for (let index = children.length - 1; index >= 0; index -= 1) {
        postOrderStack.push({ id: children[index]!.id, expanded: false });
      }
      continue;
    }
    if (children.length === 0) {
      subtreeWidth.set(frame.id, cardWidth);
    } else {
      let childrenSpan = 0;
      for (let index = 0; index < children.length; index += 1) {
        childrenSpan += subtreeWidth.get(children[index]!.id) ?? cardWidth;
        if (index > 0) childrenSpan += horizontalGap;
      }
      subtreeWidth.set(frame.id, Math.max(cardWidth, childrenSpan));
    }
  }

  // Iterative top-down X assignment: center each parent over its children span.
  const xById = new Map<TreeNodeId, number>();
  const xStack: Array<{ readonly id: TreeNodeId; readonly leftEdge: number }> = [];
  let rootCursorX = padding;
  for (const root of orderedRoots) {
    const rootSpan = subtreeWidth.get(root.id) ?? cardWidth;
    xStack.push({ id: root.id, leftEdge: rootCursorX });
    rootCursorX += rootSpan + rootGap;
  }
  while (xStack.length > 0) {
    const { id, leftEdge } = xStack.pop()!;
    const width = subtreeWidth.get(id) ?? cardWidth;
    xById.set(id, leftEdge + (width - cardWidth) / 2);

    const children = orderedChildren.get(id) ?? [];
    if (children.length === 0) continue;

    let childrenSpan = 0;
    for (let index = 0; index < children.length; index += 1) {
      childrenSpan += subtreeWidth.get(children[index]!.id) ?? cardWidth;
      if (index > 0) childrenSpan += horizontalGap;
    }
    let cursorX = leftEdge + (width - childrenSpan) / 2;
    const childPlacements: Array<{ readonly id: TreeNodeId; readonly leftEdge: number }> = [];
    for (const child of children) {
      const childSpan = subtreeWidth.get(child.id) ?? cardWidth;
      childPlacements.push({ id: child.id, leftEdge: cursorX });
      cursorX += childSpan + horizontalGap;
    }
    for (let index = childPlacements.length - 1; index >= 0; index -= 1) {
      xStack.push(childPlacements[index]!);
    }
  }

  // Iterative DAG longest-path Y assignment so multi-parent nodes always sit below every parent
  // with at least `verticalGap` clearance, without recursion stack overflow.
  const yById = new Map<TreeNodeId, number>();
  const yVisiting = new Set<TreeNodeId>();
  const yStack: Array<{ readonly id: TreeNodeId; readonly expanded: boolean }> = [];
  for (let index = sortedNodes.length - 1; index >= 0; index -= 1) {
    yStack.push({ id: sortedNodes[index]!.id, expanded: false });
  }
  while (yStack.length > 0) {
    const frame = yStack.pop()!;
    if (yById.has(frame.id)) continue;
    const node = byId.get(frame.id);
    if (node === undefined) {
      yById.set(frame.id, padding);
      continue;
    }
    if (!frame.expanded) {
      yVisiting.add(frame.id);
      yStack.push({ id: frame.id, expanded: true });
      for (const parentId of node.parents) {
        if (!byId.has(parentId) || yById.has(parentId) || yVisiting.has(parentId)) continue;
        yStack.push({ id: parentId, expanded: false });
      }
      continue;
    }
    let y = padding;
    for (const parentId of node.parents) {
      const parentY = yById.get(parentId);
      if (parentY === undefined) continue;
      const candidateY = parentY + heightOf(parentId) + verticalGap;
      if (candidateY > y) y = candidateY;
    }
    yVisiting.delete(frame.id);
    yById.set(frame.id, y);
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
    const seenParents = new Set<TreeNodeId>();
    const uniqueParents: Array<TreeLayoutNode> = [];
    for (const parentId of placed.node.parents) {
      if (seenParents.has(parentId)) continue;
      seenParents.add(parentId);
      const parent = nodeById.get(parentId);
      if (parent !== undefined) {
        uniqueParents.push(parent);
      }
    }
    if (uniqueParents.length === 0) continue;

    // Order multiple incoming edges left-to-right so arrival ports never cross unnecessarily.
    if (uniqueParents.length > 1) {
      uniqueParents.sort((left, right) => left.x - right.x);
    }

    for (let index = 0; index < uniqueParents.length; index += 1) {
      const parent = uniqueParents[index]!;
      const x1 = parent.x + parent.width / 2;
      const y1 = parent.y + parent.height;
      const portSpread =
        uniqueParents.length > 1
          ? (index - (uniqueParents.length - 1) / 2) * Math.min(28, Math.round(placed.width * 0.14))
          : 0;
      const x2 = Math.round(placed.x + placed.width / 2 + portSpread);
      const y2 = placed.y;
      edges.push({
        id: `${parent.node.id}->${placed.node.id}`,
        fromId: parent.node.id,
        toId: placed.node.id,
        x1,
        y1,
        x2,
        y2,
        path: routeEdgePath(
          parent,
          placed,
          x1,
          y1,
          x2,
          y2,
          layoutNodes,
          horizontalGap,
          verticalGap,
        ),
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
