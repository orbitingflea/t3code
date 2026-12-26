import {
  orderTreeChatSiblings,
  projectVisibleTreeChatNodes,
} from "@t3tools/contracts/fork/treeChatTopology";
import type { TreeChatNode, TreeNodeId } from "@t3tools/contracts/fork/treeChat";

export const TREE_CARD_WIDTH = 420;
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
  readonly componentId: number;
}

export interface TreeLayoutEdge {
  readonly id: string;
  readonly fromId: TreeNodeId;
  readonly toId: TreeNodeId;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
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

function orderSiblings(
  siblings: ReadonlyArray<TreeChatNode>,
  orderSeqById: ReadonlyMap<TreeNodeId, number>,
): Array<TreeChatNode> {
  return orderTreeChatSiblings(siblings, orderSeqById);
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
): {
  readonly path: string;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
} {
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
    const dy = Math.max(24, (y2 - y1) * 0.5);
    return {
      path: bezierEdgePath(x1, y1, x2, y2),
      minX: Math.min(x1, x2),
      maxX: Math.max(x1, x2),
      minY: Math.min(y1, y2, y2 - dy),
      maxY: Math.max(y1, y2, y1 + dy),
    };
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
    return {
      path: roundedOrthogonalPath([
        { x: x1, y: y1 },
        { x: x1, y: channelY },
        { x: x2, y: channelY },
        { x: x2, y: y2 },
      ]),
      minX: Math.min(x1, x2),
      maxX: Math.max(x1, x2),
      minY: Math.min(y1, y2, channelY),
      maxY: Math.max(y1, y2, channelY),
    };
  }

  return {
    path: roundedOrthogonalPath([
      { x: x1, y: y1 },
      { x: x1, y: stubY },
      { x: corridorX, y: stubY },
      { x: corridorX, y: channelY },
      { x: x2, y: channelY },
      { x: x2, y: y2 },
    ]),
    minX: Math.min(x1, x2, corridorX),
    maxX: Math.max(x1, x2, corridorX),
    minY: Math.min(y1, y2, stubY, channelY),
    maxY: Math.max(y1, y2, stubY, channelY),
  };
}

function resolveLayerOverlaps(targets: ReadonlyArray<number>, minStep: number): Array<number> {
  const count = targets.length;
  if (count === 0) return [];
  if (count === 1) return [targets[0]!];

  // Pool Adjacent Violators solves min sum((x_i - target_i)^2) s.t. x_{i+1} - x_i >= minStep
  // in O(k), keeping merged sibling clusters dead-center around their barycenter.
  const blocks: Array<{ start: number; end: number; sum: number; count: number }> = [];
  for (let index = 0; index < count; index += 1) {
    blocks.push({
      start: index,
      end: index,
      sum: targets[index]! - index * minStep,
      count: 1,
    });
    while (blocks.length >= 2) {
      const top = blocks[blocks.length - 1]!;
      const prev = blocks[blocks.length - 2]!;
      if (prev.sum / prev.count <= top.sum / top.count) break;
      prev.end = top.end;
      prev.sum += top.sum;
      prev.count += top.count;
      blocks.pop();
    }
  }

  const resolved = new Array<number>(count);
  for (const block of blocks) {
    const mean = block.sum / block.count;
    for (let index = block.start; index <= block.end; index += 1) {
      resolved[index] = mean + index * minStep;
    }
  }
  return resolved;
}

function layoutPureTreeComponent(input: {
  readonly compNodes: ReadonlyArray<TreeChatNode>;
  readonly primaryParent: ReadonlyMap<TreeNodeId, TreeNodeId | null>;
  readonly byId: ReadonlyMap<TreeNodeId, TreeChatNode>;
  readonly orderSeqById: ReadonlyMap<TreeNodeId, number>;
  readonly heightOf: (id: TreeNodeId) => number;
  readonly cardWidth: number;
  readonly horizontalGap: number;
  readonly verticalGap: number;
  readonly rootGap: number;
  readonly padding: number;
}): {
  readonly xById: Map<TreeNodeId, number>;
  readonly yById: Map<TreeNodeId, number>;
  readonly minX: number;
  readonly maxX: number;
} {
  const {
    compNodes,
    primaryParent,
    byId,
    orderSeqById,
    heightOf,
    cardWidth,
    horizontalGap,
    verticalGap,
    rootGap,
    padding,
  } = input;

  const childrenByParent = new Map<TreeNodeId, Array<TreeChatNode>>();
  const roots: Array<TreeChatNode> = [];
  for (const node of compNodes) {
    const parentId = primaryParent.get(node.id) ?? null;
    if (parentId === null) {
      roots.push(node);
    } else {
      const list = childrenByParent.get(parentId) ?? [];
      list.push(node);
      childrenByParent.set(parentId, list);
    }
  }

  const orderedRoots = orderSiblings(roots, orderSeqById);
  const orderedChildren = new Map<TreeNodeId, ReadonlyArray<TreeChatNode>>();
  for (const [parentId, children] of childrenByParent) {
    orderedChildren.set(parentId, orderSiblings(children, orderSeqById));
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
  let rootCursorX = 0;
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

  // Iterative longest-path Y assignment.
  const yById = new Map<TreeNodeId, number>();
  const yVisiting = new Set<TreeNodeId>();
  const yStack: Array<{ readonly id: TreeNodeId; readonly expanded: boolean }> = [];
  for (let index = compNodes.length - 1; index >= 0; index -= 1) {
    yStack.push({ id: compNodes[index]!.id, expanded: false });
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

  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  for (const node of compNodes) {
    const x = xById.get(node.id) ?? 0;
    if (x < minX) minX = x;
    if (x + cardWidth > maxX) maxX = x + cardWidth;
  }

  return {
    xById,
    yById,
    minX: Number.isFinite(minX) ? minX : 0,
    maxX: Number.isFinite(maxX) ? maxX : cardWidth,
  };
}

function layoutDagComponent(input: {
  readonly compNodes: ReadonlyArray<TreeChatNode>;
  readonly validParentsById: ReadonlyMap<TreeNodeId, ReadonlyArray<TreeNodeId>>;
  readonly orderSeqById: ReadonlyMap<TreeNodeId, number>;
  readonly heightOf: (id: TreeNodeId) => number;
  readonly cardWidth: number;
  readonly horizontalGap: number;
  readonly verticalGap: number;
  readonly padding: number;
}): {
  readonly xById: Map<TreeNodeId, number>;
  readonly yById: Map<TreeNodeId, number>;
  readonly minX: number;
  readonly maxX: number;
} {
  const {
    compNodes,
    validParentsById,
    orderSeqById,
    heightOf,
    cardWidth,
    horizontalGap,
    verticalGap,
    padding,
  } = input;
  const minStep = cardWidth + horizontalGap;
  const compIds = new Set(compNodes.map((node) => node.id));
  const childrenById = new Map<TreeNodeId, Array<TreeNodeId>>();
  for (const node of compNodes) {
    for (const parentId of validParentsById.get(node.id) ?? []) {
      if (!compIds.has(parentId)) continue;
      const list = childrenById.get(parentId) ?? [];
      list.push(node.id);
      childrenById.set(parentId, list);
    }
  }

  // Iterative topological layer depth (depth = 0 for roots, max(depth(parent)) + 1 otherwise).
  const depthById = new Map<TreeNodeId, number>();
  const visiting = new Set<TreeNodeId>();
  const depthStack: Array<{ readonly id: TreeNodeId; readonly expanded: boolean }> = [];
  for (let index = compNodes.length - 1; index >= 0; index -= 1) {
    depthStack.push({ id: compNodes[index]!.id, expanded: false });
  }
  while (depthStack.length > 0) {
    const frame = depthStack.pop()!;
    if (depthById.has(frame.id)) continue;
    const parents = validParentsById.get(frame.id) ?? [];
    if (!frame.expanded) {
      visiting.add(frame.id);
      depthStack.push({ id: frame.id, expanded: true });
      for (const parentId of parents) {
        if (!compIds.has(parentId) || depthById.has(parentId) || visiting.has(parentId)) continue;
        depthStack.push({ id: parentId, expanded: false });
      }
      continue;
    }
    let depth = 0;
    for (const parentId of parents) {
      const parentDepth = depthById.get(parentId);
      if (parentDepth !== undefined && parentDepth + 1 > depth) {
        depth = parentDepth + 1;
      }
    }
    visiting.delete(frame.id);
    depthById.set(frame.id, depth);
  }

  let maxDepth = 0;
  for (const depth of depthById.values()) {
    if (depth > maxDepth) maxDepth = depth;
  }
  const layers: Array<Array<TreeChatNode>> = Array.from({ length: maxDepth + 1 }, () => []);
  for (const node of compNodes) {
    layers[depthById.get(node.id) ?? 0]!.push(node);
  }

  const xById = new Map<TreeNodeId, number>();

  // Layer 0 ordering and initial placement.
  layers[0] = orderSiblings(layers[0]!, orderSeqById);
  for (let index = 0; index < layers[0]!.length; index += 1) {
    xById.set(layers[0]![index]!.id, index * minStep);
  }

  const averageX = (ids: ReadonlyArray<TreeNodeId>): number | null => {
    let sum = 0;
    let count = 0;
    for (const id of ids) {
      const value = xById.get(id);
      if (value !== undefined) {
        sum += value;
        count += 1;
      }
    }
    return count > 0 ? sum / count : null;
  };

  // Top-down layer ordering by mean parent X (preserving edit-sibling adjacency) + PAV placement.
  for (let depth = 1; depth <= maxDepth; depth += 1) {
    const ordered = orderSiblings(layers[depth]!, orderSeqById);
    const layerIds = new Set(ordered.map((node) => node.id));
    const nodeByLayerId = new Map(ordered.map((node) => [node.id, node] as const));
    const siblingRank = new Map<TreeNodeId, number>();
    for (let index = 0; index < ordered.length; index += 1) {
      siblingRank.set(ordered[index]!.id, index);
    }

    const sortKeyById = new Map<TreeNodeId, number>();
    for (const node of ordered) {
      let anchor = node;
      const seen = new Set<TreeNodeId>([anchor.id]);
      while (
        anchor.editedFromId !== null &&
        layerIds.has(anchor.editedFromId) &&
        !seen.has(anchor.editedFromId)
      ) {
        seen.add(anchor.editedFromId);
        anchor = nodeByLayerId.get(anchor.editedFromId)!;
      }
      const parentMean = averageX(validParentsById.get(anchor.id) ?? []);
      sortKeyById.set(node.id, parentMean ?? Number.POSITIVE_INFINITY);
    }

    const sortedLayer = [...ordered].toSorted((left, right) => {
      const leftKey = sortKeyById.get(left.id) ?? Number.POSITIVE_INFINITY;
      const rightKey = sortKeyById.get(right.id) ?? Number.POSITIVE_INFINITY;
      if (leftKey !== rightKey) return leftKey - rightKey;
      return (siblingRank.get(left.id) ?? 0) - (siblingRank.get(right.id) ?? 0);
    });
    layers[depth] = sortedLayer;

    const targets: Array<number> = [];
    for (let index = 0; index < sortedLayer.length; index += 1) {
      const node = sortedLayer[index]!;
      const mean = averageX(validParentsById.get(node.id) ?? []);
      if (mean !== null) {
        targets.push(mean);
      } else {
        const prev = targets[index - 1];
        targets.push(prev === undefined ? 0 : prev + minStep);
      }
    }
    const placed = resolveLayerOverlaps(targets, minStep);
    for (let index = 0; index < sortedLayer.length; index += 1) {
      xById.set(sortedLayer[index]!.id, placed[index]!);
    }
  }

  // Iterative bottom-up + top-down barycenter centering so diamond merges and forks align symmetrically.
  for (let sweep = 0; sweep < 4; sweep += 1) {
    for (let depth = maxDepth - 1; depth >= 0; depth -= 1) {
      const layer = layers[depth]!;
      if (layer.length === 0) continue;
      const targets = layer.map((node) => {
        const childMean = averageX(childrenById.get(node.id) ?? []);
        return childMean ?? xById.get(node.id) ?? 0;
      });
      const placed = resolveLayerOverlaps(targets, minStep);
      for (let index = 0; index < layer.length; index += 1) {
        xById.set(layer[index]!.id, placed[index]!);
      }
    }
    for (let depth = 1; depth <= maxDepth; depth += 1) {
      const layer = layers[depth]!;
      if (layer.length === 0) continue;
      const targets = layer.map((node) => {
        const parentMean = averageX(validParentsById.get(node.id) ?? []);
        return parentMean ?? xById.get(node.id) ?? 0;
      });
      const placed = resolveLayerOverlaps(targets, minStep);
      for (let index = 0; index < layer.length; index += 1) {
        xById.set(layer[index]!.id, placed[index]!);
      }
    }
  }

  // Final balanced pass centering interior merge/branch nodes between parents and children.
  for (let depth = 0; depth <= maxDepth; depth += 1) {
    const layer = layers[depth]!;
    if (layer.length === 0) continue;
    const targets = layer.map((node) => {
      const parentMean = averageX(validParentsById.get(node.id) ?? []);
      const childMean = averageX(childrenById.get(node.id) ?? []);
      if (parentMean !== null && childMean !== null) return (parentMean + childMean) / 2;
      if (parentMean !== null) return parentMean;
      if (childMean !== null) return childMean;
      return xById.get(node.id) ?? 0;
    });
    const placed = resolveLayerOverlaps(targets, minStep);
    for (let index = 0; index < layer.length; index += 1) {
      xById.set(layer[index]!.id, placed[index]!);
    }
  }

  // Layer-aligned Y assignment guarantees zero vertical overlap even across skip edges.
  const yById = new Map<TreeNodeId, number>();
  let layerY = padding;
  for (let depth = 0; depth <= maxDepth; depth += 1) {
    const layer = layers[depth]!;
    if (layer.length === 0) continue;
    let maxHeight = 0;
    for (const node of layer) {
      yById.set(node.id, layerY);
      const height = heightOf(node.id);
      if (height > maxHeight) maxHeight = height;
    }
    layerY += maxHeight + verticalGap;
  }

  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  for (const node of compNodes) {
    const x = xById.get(node.id) ?? 0;
    if (x < minX) minX = x;
    if (x + cardWidth > maxX) maxX = x + cardWidth;
  }

  return {
    xById,
    yById,
    minX: Number.isFinite(minX) ? minX : 0,
    maxX: Number.isFinite(maxX) ? maxX : cardWidth,
  };
}

/**
 * Pure deterministic top-down tidy layout for a forest of 0+ roots with dynamic per-card measured
 * heights and symmetric layered DAG centering for multi-parent merge components. Guarantees zero
 * bounding-box overlap and runs fully iteratively so arbitrarily deep chains never overflow.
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

  const visibleProjection = projectVisibleTreeChatNodes(nodes);
  const visibleNodes = visibleProjection.nodes;
  const orderSeqById = visibleProjection.orderSeqById;

  if (visibleNodes.length === 0) {
    return {
      nodes: [],
      nodeById: new Map(),
      edges: [],
      bounds: { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 },
    };
  }

  const sortedNodes = [...visibleNodes].toSorted((left, right) => {
    const diff =
      (orderSeqById.get(left.id) ?? left.seq) - (orderSeqById.get(right.id) ?? right.seq);
    return diff !== 0 ? diff : left.seq - right.seq;
  });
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

  // Deduplicated valid in-graph parents per node.
  const validParentsById = new Map<TreeNodeId, ReadonlyArray<TreeNodeId>>();
  for (const node of sortedNodes) {
    const seen = new Set<TreeNodeId>();
    const valid: Array<TreeNodeId> = [];
    for (const parentId of node.parents) {
      if (parentId === node.id || !byId.has(parentId) || seen.has(parentId)) continue;
      seen.add(parentId);
      valid.push(parentId);
    }
    validParentsById.set(node.id, valid);
  }

  // Disjoint-set union builds both the spanning-forest primaryParent and weakly connected components.
  const makeUnionFind = () => {
    const parent = new Map<TreeNodeId, TreeNodeId>();
    const rank = new Map<TreeNodeId, number>();
    const find = (id: TreeNodeId): TreeNodeId => {
      let root = id;
      while (true) {
        const next = parent.get(root);
        if (next === undefined || next === root) break;
        root = next;
      }
      let cursor = id;
      while (cursor !== root) {
        const next = parent.get(cursor)!;
        parent.set(cursor, root);
        cursor = next;
      }
      return root;
    };
    const union = (a: TreeNodeId, b: TreeNodeId) => {
      const rootA = find(a);
      const rootB = find(b);
      if (rootA === rootB) return;
      const rankA = rank.get(rootA) ?? 0;
      const rankB = rank.get(rootB) ?? 0;
      if (rankA < rankB) {
        parent.set(rootA, rootB);
      } else if (rankA > rankB) {
        parent.set(rootB, rootA);
      } else {
        parent.set(rootB, rootA);
        rank.set(rootA, rankA + 1);
      }
    };
    return { find, union };
  };

  const treeUf = makeUnionFind();
  const wccUf = makeUnionFind();
  const primaryParent = new Map<TreeNodeId, TreeNodeId | null>();

  for (const node of sortedNodes) {
    const parents = validParentsById.get(node.id) ?? [];
    let chosen: TreeNodeId | null = null;
    for (const parentId of parents) {
      wccUf.union(node.id, parentId);
      if (chosen === null && treeUf.find(node.id) !== treeUf.find(parentId)) {
        chosen = parentId;
        treeUf.union(node.id, parentId);
      }
    }
    primaryParent.set(node.id, chosen);
  }

  // Group nodes into weakly connected components ordered by earliest seq (keeping root edit-siblings adjacent).
  const compMap = new Map<TreeNodeId, Array<TreeChatNode>>();
  for (const node of sortedNodes) {
    const key = wccUf.find(node.id);
    const list = compMap.get(key) ?? [];
    list.push(node);
    compMap.set(key, list);
  }

  const repToCompNodes = new Map<TreeNodeId, Array<TreeChatNode>>();
  const componentReps: Array<TreeChatNode> = [];
  for (const compNodes of compMap.values()) {
    const rep =
      compNodes.find((node) => (validParentsById.get(node.id)?.length ?? 0) === 0) ?? compNodes[0]!;
    componentReps.push(rep);
    repToCompNodes.set(rep.id, compNodes);
  }
  const orderedReps = orderSiblings(componentReps, orderSeqById);

  const xById = new Map<TreeNodeId, number>();
  const yById = new Map<TreeNodeId, number>();
  const componentIdById = new Map<TreeNodeId, number>();
  let cursorX = padding;

  for (let compIndex = 0; compIndex < orderedReps.length; compIndex += 1) {
    const rep = orderedReps[compIndex]!;
    const compNodes = repToCompNodes.get(rep.id)!;
    const hasMergeNode = compNodes.some((node) => (validParentsById.get(node.id)?.length ?? 0) > 1);

    const compResult = hasMergeNode
      ? layoutDagComponent({
          compNodes,
          validParentsById,
          orderSeqById,
          heightOf,
          cardWidth,
          horizontalGap,
          verticalGap,
          padding,
        })
      : layoutPureTreeComponent({
          compNodes,
          primaryParent,
          byId,
          orderSeqById,
          heightOf,
          cardWidth,
          horizontalGap,
          verticalGap,
          rootGap,
          padding,
        });

    const shiftX = cursorX - compResult.minX;
    for (const node of compNodes) {
      xById.set(node.id, (compResult.xById.get(node.id) ?? 0) + shiftX);
      yById.set(node.id, compResult.yById.get(node.id) ?? padding);
      componentIdById.set(node.id, compIndex);
    }
    cursorX += compResult.maxX - compResult.minX + rootGap;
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
      componentId: componentIdById.get(node.id) ?? 0,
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
      const routed = routeEdgePath(
        parent,
        placed,
        x1,
        y1,
        x2,
        y2,
        layoutNodes,
        horizontalGap,
        verticalGap,
      );
      edges.push({
        id: `${parent.node.id}->${placed.node.id}`,
        fromId: parent.node.id,
        toId: placed.node.id,
        x1,
        y1,
        x2,
        y2,
        minX: routed.minX,
        maxX: routed.maxX,
        minY: routed.minY,
        maxY: routed.maxY,
        path: routed.path,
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
