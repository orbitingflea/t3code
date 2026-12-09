import { ThreadId, TreeNodeId, type TreeChatNode } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { computeTreeLayout, TREE_CARD_WIDTH, TREE_VERTICAL_GAP } from "./treeLayout";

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
});
