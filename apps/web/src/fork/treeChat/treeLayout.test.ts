import {
  buildOrderedTreeChatTopology,
  projectVisibleTreeChatNodes,
} from "@t3tools/contracts/fork/treeChatTopology";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { type TreeChatNode, TreeNodeId } from "@t3tools/contracts/fork/treeChat";
import { describe, expect, it, vi } from "vite-plus/test";

import { computeTreeLayout, TREE_CARD_WIDTH, TREE_VERTICAL_GAP } from "./treeLayout";
import { drawTreeChatZoomCanvas } from "./TreeChatZoomCanvas";

const threadId = ThreadId.make("thread-layout-test");

function makeNode(
  id: string,
  seq: number,
  options?: {
    readonly parents?: ReadonlyArray<string>;
    readonly role?: "user" | "assistant";
    readonly editedFromId?: string | null;
  },
): TreeChatNode {
  return {
    id: TreeNodeId.make(id),
    threadId,
    parents: (options?.parents ?? []).map((parent) => TreeNodeId.make(parent)),
    role: options?.role ?? "assistant",
    text: `Card ${id}`,
    quote: null,
    sourceRunId: null,
    editedFromId: options?.editedFromId == null ? null : TreeNodeId.make(options.editedFromId),
    createdAt: `2026-12-09T00:00:0${seq}.000Z`,
    seq,
    reactions: [],
    doneOverride: null,
  };
}

function assertNoOverlaps(layout: ReturnType<typeof computeTreeLayout>) {
  for (let i = 0; i < layout.nodes.length; i += 1) {
    const a = layout.nodes[i]!;
    for (let j = i + 1; j < layout.nodes.length; j += 1) {
      const b = layout.nodes[j]!;
      const separated =
        a.x + a.width <= b.x ||
        b.x + b.width <= a.x ||
        a.y + a.height <= b.y ||
        b.y + b.height <= a.y;
      expect(separated, `${a.node.id} overlaps ${b.node.id}`).toBe(true);
    }
  }
}

describe("computeTreeLayout", () => {
  it("lays out a top-down branching tree with centered parents and zero overlaps", () => {
    const nodes = [
      makeNode("root", 1, { role: "user" }),
      makeNode("left", 2, { parents: ["root"] }),
      makeNode("right", 3, { parents: ["root"] }),
      makeNode("left-child", 4, { parents: ["left"], role: "user" }),
    ];

    const layout = computeTreeLayout(nodes, {
      root: 120,
      left: 160,
      right: 100,
      "left-child": 140,
    });
    assertNoOverlaps(layout);

    const root = layout.nodeById.get(TreeNodeId.make("root"))!;
    const left = layout.nodeById.get(TreeNodeId.make("left"))!;
    const right = layout.nodeById.get(TreeNodeId.make("right"))!;
    const leftChild = layout.nodeById.get(TreeNodeId.make("left-child"))!;

    expect(left.y).toBe(root.y + 120 + TREE_VERTICAL_GAP);
    expect(right.y).toBe(root.y + 120 + TREE_VERTICAL_GAP);
    expect(leftChild.y).toBe(left.y + 160 + TREE_VERTICAL_GAP);
    expect(left.x + TREE_CARD_WIDTH).toBeLessThan(right.x);
    expect(root.x).toBe(Math.round((left.x + right.x) / 2));
    expect(layout.edges).toHaveLength(3);
  });

  it("reflows descendants downward when a parent card expands in height", () => {
    const nodes = [
      makeNode("root", 1, { role: "user" }),
      makeNode("child", 2, { parents: ["root"] }),
    ];

    const collapsed = computeTreeLayout(nodes, { root: 180, child: 120 });
    const expanded = computeTreeLayout(nodes, { root: 420, child: 120 });

    const collapsedChild = collapsed.nodeById.get(TreeNodeId.make("child"))!;
    const expandedChild = expanded.nodeById.get(TreeNodeId.make("child"))!;
    expect(expandedChild.y - collapsedChild.y).toBe(240);
    assertNoOverlaps(expanded);
  });

  it("supports multi-root forests, edit-as-sibling ordering, and multi-parent merge nodes", () => {
    const nodes = [
      makeNode("r1", 1, { role: "user" }),
      makeNode("c1", 2, { parents: ["r1"], role: "user" }),
      makeNode("c2", 3, { parents: ["r1"], role: "user" }),
      makeNode("c1-edit", 4, { parents: ["r1"], role: "user", editedFromId: "c1" }),
      makeNode("merge", 5, { parents: ["c1", "c2"] }),
      makeNode("r2", 6, { role: "user" }),
    ];

    const layout = computeTreeLayout(nodes, {
      r1: 110,
      c1: 140,
      c2: 200,
      "c1-edit": 140,
      merge: 130,
      r2: 110,
    });
    assertNoOverlaps(layout);

    const c1 = layout.nodeById.get(TreeNodeId.make("c1"))!;
    const c1Edit = layout.nodeById.get(TreeNodeId.make("c1-edit"))!;
    const c2 = layout.nodeById.get(TreeNodeId.make("c2"))!;
    const merge = layout.nodeById.get(TreeNodeId.make("merge"))!;
    const r2 = layout.nodeById.get(TreeNodeId.make("r2"))!;

    // Edit sibling sits immediately to the right of the original card, before c2.
    expect(c1.x).toBeLessThan(c1Edit.x);
    expect(c1Edit.x).toBeLessThan(c2.x);
    // Merge card sits below the taller of its parents (c2: 200px).
    expect(merge.y).toBe(c2.y + 200 + TREE_VERTICAL_GAP);
    expect(layout.edges.filter((edge) => edge.toId === TreeNodeId.make("merge"))).toHaveLength(2);
    // Second root tree sits cleanly to the right of the first root tree.
    expect(r2.x).toBeGreaterThan(c2.x + TREE_CARD_WIDTH);
  });

  it("handles deep chains iteratively without stack overflow and deduplicates repeated parents", () => {
    const depth = 5_000;
    const chain: Array<TreeChatNode> = [];
    for (let index = 0; index < depth; index += 1) {
      chain.push(
        makeNode(`n-${index}`, index + 1, {
          parents: index === 0 ? [] : [`n-${index - 1}`, `n-${index - 1}`],
          role: index % 2 === 0 ? "user" : "assistant",
        }),
      );
    }

    const layout = computeTreeLayout(chain);
    expect(layout.nodes).toHaveLength(depth);
    expect(layout.edges).toHaveLength(depth - 1);
    const uniqueEdgeIds = new Set(layout.edges.map((edge) => edge.id));
    expect(uniqueEdgeIds.size).toBe(layout.edges.length);
  });

  it("routes multi-parent merge edges around unrelated intermediate cards", () => {
    const nodes = [
      makeNode("root", 1, { role: "user" }),
      makeNode("left", 2, { parents: ["root"] }),
      makeNode("middle", 3, { parents: ["root"] }),
      makeNode("right", 4, { parents: ["root"] }),
      makeNode("left-child", 5, { parents: ["left"], role: "user" }),
      makeNode("middle-child", 6, { parents: ["middle"], role: "user" }),
      makeNode("merge", 7, { parents: ["left-child", "right"] }),
    ];

    const layout = computeTreeLayout(nodes, {
      root: 100,
      left: 120,
      middle: 120,
      right: 120,
      "left-child": 140,
      "middle-child": 140,
      merge: 120,
    });
    assertNoOverlaps(layout);

    const middleChild = layout.nodeById.get(TreeNodeId.make("middle-child"))!;
    const rightEdge = layout.edges.find(
      (edge) => edge.fromId === TreeNodeId.make("right") && edge.toId === TreeNodeId.make("merge"),
    )!;
    expect(rightEdge).toBeDefined();

    // Sample points along the SVG path commands and verify none cut through the middle-child box.
    const tokens = rightEdge.path.match(/[MLCQ]|-?\d+(?:\.\d+)?/g) ?? [];
    const points: Array<{ readonly x: number; readonly y: number }> = [];
    let current = { x: 0, y: 0 };
    for (let i = 0; i < tokens.length;) {
      const cmd = tokens[i]!;
      i += 1;
      if (cmd === "M" || cmd === "L") {
        const x = Number(tokens[i++]);
        const y = Number(tokens[i++]);
        if (cmd === "L") {
          for (let step = 1; step <= 16; step += 1) {
            const t = step / 16;
            points.push({ x: current.x + (x - current.x) * t, y: current.y + (y - current.y) * t });
          }
        }
        current = { x, y };
        points.push(current);
      } else if (cmd === "C") {
        const x1 = Number(tokens[i++]);
        const y1 = Number(tokens[i++]);
        const x2 = Number(tokens[i++]);
        const y2 = Number(tokens[i++]);
        const x3 = Number(tokens[i++]);
        const y3 = Number(tokens[i++]);
        for (let step = 1; step <= 24; step += 1) {
          const t = step / 24;
          const mt = 1 - t;
          points.push({
            x:
              mt * mt * mt * current.x +
              3 * mt * mt * t * x1 +
              3 * mt * t * t * x2 +
              t * t * t * x3,
            y:
              mt * mt * mt * current.y +
              3 * mt * mt * t * y1 +
              3 * mt * t * t * y2 +
              t * t * t * y3,
          });
        }
        current = { x: x3, y: y3 };
      } else if (cmd === "Q") {
        const x1 = Number(tokens[i++]);
        const y1 = Number(tokens[i++]);
        const x2 = Number(tokens[i++]);
        const y2 = Number(tokens[i++]);
        for (let step = 1; step <= 16; step += 1) {
          const t = step / 16;
          const mt = 1 - t;
          points.push({
            x: mt * mt * current.x + 2 * mt * t * x1 + t * t * x2,
            y: mt * mt * current.y + 2 * mt * t * y1 + t * t * y2,
          });
        }
        current = { x: x2, y: y2 };
      }
    }

    const hitsMiddleChild = points.some(
      (pt) =>
        pt.x > middleChild.x + 2 &&
        pt.x < middleChild.x + middleChild.width - 2 &&
        pt.y > middleChild.y + 2 &&
        pt.y < middleChild.y + middleChild.height - 2,
    );
    expect(hitsMiddleChild).toBe(false);

    // Edge bounds must encompass the full routed path so zoom-canvas culling keeps visible corridors.
    for (const pt of points) {
      expect(rightEdge.minX).toBeLessThanOrEqual(pt.x + 1);
      expect(rightEdge.maxX).toBeGreaterThanOrEqual(pt.x - 1);
    }
    const corridorEdge = {
      ...rightEdge,
      x1: 0,
      x2: 0,
      minX: 0,
      maxX: 300,
      y1: 0,
      y2: 400,
      minY: 0,
      maxY: 400,
    };
    const stroke = vi.fn();
    const fakeCtx = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      scale: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke,
    } as unknown as CanvasRenderingContext2D;
    const fakeCanvas = {
      width: 200,
      height: 200,
      getContext: () => fakeCtx,
    } as unknown as HTMLCanvasElement;
    // Endpoints at world x=0 map to screen x=-100 (left of -40 cull), while corridor maxX=300 maps to x=200 (on screen).
    drawTreeChatZoomCanvas({
      canvas: fakeCanvas,
      width: 200,
      height: 200,
      dpr: 1,
      layout: {
        nodes: [],
        nodeById: new Map(),
        edges: [corridorEdge],
        bounds: { minX: 0, minY: 0, maxX: 300, maxY: 400, width: 300, height: 400 },
      },
      camera: { x: -100, y: 0, zoom: 1 },
      doneById: new Map(),
      hoveredNodeId: null,
      hideResolved: false,
      pinnedUnreadIds: new Set(),
      palette: {
        card: "#fff",
        message: "#eee",
        border: "#ccc",
        edge: "#999",
        text: "#111",
        muted: "#666",
        live: "#0a0",
        closed: "#aaa",
      },
    });
    expect(stroke).toHaveBeenCalledOnce();
  });

  it("centers symmetric diamond DAG merges under parents and isolates multi-root components", () => {
    const nodes = [
      makeNode("old-root", 1, { role: "user" }),
      makeNode("old-reply", 2, { parents: ["old-root"] }),
      makeNode("dag-root", 3),
      makeNode("branch-left", 4, { parents: ["dag-root"] }),
      makeNode("branch-right", 5, { parents: ["dag-root"] }),
      makeNode("merge", 6, { parents: ["branch-left", "branch-right"] }),
      makeNode("fix-left", 7, { parents: ["merge"] }),
      makeNode("fix-right", 8, { parents: ["merge"] }),
    ];

    const layout = computeTreeLayout(nodes, {
      "old-root": 60,
      "old-reply": 90,
      "dag-root": 260,
      "branch-left": 280,
      "branch-right": 310,
      merge: 340,
      "fix-left": 200,
      "fix-right": 180,
    });
    assertNoOverlaps(layout);

    const oldReply = layout.nodeById.get(TreeNodeId.make("old-reply"))!;
    const dagRoot = layout.nodeById.get(TreeNodeId.make("dag-root"))!;
    const branchLeft = layout.nodeById.get(TreeNodeId.make("branch-left"))!;
    const branchRight = layout.nodeById.get(TreeNodeId.make("branch-right"))!;
    const merge = layout.nodeById.get(TreeNodeId.make("merge"))!;
    const fixLeft = layout.nodeById.get(TreeNodeId.make("fix-left"))!;
    const fixRight = layout.nodeById.get(TreeNodeId.make("fix-right"))!;

    expect(oldReply.componentId).toBe(0);
    expect(dagRoot.componentId).toBe(1);
    expect(branchLeft.x).toBeGreaterThan(oldReply.x + TREE_CARD_WIDTH);

    expect(dagRoot.x).toBe(Math.round((branchLeft.x + branchRight.x) / 2));
    expect(merge.x).toBe(Math.round((branchLeft.x + branchRight.x) / 2));
    expect(merge.x).toBe(Math.round((fixLeft.x + fixRight.x) / 2));
    expect(fixLeft.x).toBe(branchLeft.x);
    expect(fixRight.x).toBe(branchRight.x);
    expect(merge.y).toBe(branchRight.y + 310 + TREE_VERTICAL_GAP);
  });

  it("avoids overlaps on asymmetric skip-edge DAGs with tall cards", () => {
    const nodes = [
      makeNode("root", 1),
      makeNode("tall-skip", 2, { parents: ["root"] }),
      makeNode("short-branch", 3, { parents: ["root"] }),
      makeNode("mid", 4, { parents: ["short-branch"] }),
      makeNode("merge", 5, { parents: ["tall-skip", "mid"] }),
    ];

    const layout = computeTreeLayout(nodes, {
      root: 120,
      "tall-skip": 620,
      "short-branch": 100,
      mid: 140,
      merge: 180,
    });
    assertNoOverlaps(layout);
  });

  it("hides consolidated source cards, preserves original left-to-right slot, and matches ordered topology", () => {
    const summaryId = TreeNodeId.make("summary-left");
    const leftId = TreeNodeId.make("left");
    const leftChildId = TreeNodeId.make("left-child");
    const nodes: ReadonlyArray<TreeChatNode> = [
      makeNode("root", 1),
      { ...makeNode("left", 2, { parents: ["root"] }), consolidatedById: summaryId },
      { ...makeNode("left-child", 3, { parents: ["left"] }), consolidatedById: summaryId },
      makeNode("right", 4, { parents: ["root"] }),
      {
        ...makeNode("summary-left", 10, { parents: ["root"] }),
        consolidatedFromIds: [leftId, leftChildId],
      },
    ];

    const layout = computeTreeLayout(nodes);
    assertNoOverlaps(layout);
    expect(layout.nodeById.has(leftId)).toBe(false);
    expect(layout.nodeById.has(leftChildId)).toBe(false);

    const summary = layout.nodeById.get(summaryId)!;
    const right = layout.nodeById.get(TreeNodeId.make("right"))!;
    // Even though summary has seq=10 > right.seq=4, it stays in left's original slot to the left of right.
    expect(summary.x).toBeLessThan(right.x);

    const visible = projectVisibleTreeChatNodes(nodes);
    const topology = buildOrderedTreeChatTopology(visible.nodes, visible.orderSeqById);
    const rootBranch = topology.roots[0]!;
    expect(rootBranch.children.map((child) => child.node.id)).toEqual([
      summaryId,
      TreeNodeId.make("right"),
    ]);
  });
});
