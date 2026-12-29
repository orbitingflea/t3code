import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { TreeNodeId } from "@t3tools/contracts/fork/treeChat";
import { describe, expect, it } from "vite-plus/test";

import {
  planTreeChatDeletion,
  planTreeChatExpansion,
  resolveEditedParents,
  type TreeChatGraphNode,
} from "./treeChatGraph.ts";

const threadId = ThreadId.make("thread-graph-test");
const id = (value: string) => TreeNodeId.make(value);

function node(
  nodeId: string,
  seq: number,
  parents: ReadonlyArray<string> = [],
  editedFromId: string | null = null,
  consolidatedById: string | null = null,
  consolidatedFromIds?: ReadonlyArray<string>,
): TreeChatGraphNode {
  return {
    id: id(nodeId),
    seq,
    parents: parents.map(id),
    editedFromId: editedFromId === null ? null : id(editedFromId),
    consolidatedById: consolidatedById === null ? null : id(consolidatedById),
    ...(consolidatedFromIds === undefined
      ? {}
      : { consolidatedFromIds: consolidatedFromIds.map(id) }),
  };
}

describe("resolveEditedParents", () => {
  const graph = [
    node("r1", 1),
    node("r2", 2),
    node("a", 3, ["r1"]),
    node("b", 4, ["a"]),
    node("c", 5, ["b"]),
  ];

  it("supports replacing full parents including empty root, adding, removing, and swap via remove+add", () => {
    expect(
      resolveEditedParents({
        threadId,
        nodeId: id("b"),
        existingParents: [id("a")],
        nodes: graph,
        parentIds: [id("r2"), id("r1"), id("r2")],
      }),
    ).toEqual({ ok: true, value: [id("r2"), id("r1")] });

    expect(
      resolveEditedParents({
        threadId,
        nodeId: id("b"),
        existingParents: [id("a")],
        nodes: graph,
        parentIds: [],
      }),
    ).toEqual({ ok: true, value: [] });

    expect(
      resolveEditedParents({
        threadId,
        nodeId: id("b"),
        existingParents: [id("a"), id("r1")],
        nodes: graph,
        removeParentIds: [id("a")],
        addParentIds: [id("r2")],
      }),
    ).toEqual({ ok: true, value: [id("r1"), id("r2")] });
  });

  it("rejects conflicting parent options, self-loops, missing parents, and descendant cycles", () => {
    expect(
      resolveEditedParents({
        threadId,
        nodeId: id("b"),
        existingParents: [id("a")],
        nodes: graph,
        parentIds: [id("r1")],
        addParentIds: [id("r2")],
      }),
    ).toMatchObject({ ok: false, error: { code: "invalid_request" } });

    expect(
      resolveEditedParents({
        threadId,
        nodeId: id("b"),
        existingParents: [id("a")],
        nodes: graph,
        addParentIds: [id("r2")],
        removeParentIds: [id("r2")],
      }),
    ).toMatchObject({ ok: false, error: { code: "invalid_request" } });

    expect(
      resolveEditedParents({
        threadId,
        nodeId: id("a"),
        existingParents: [id("r1")],
        nodes: graph,
        parentIds: [id("a")],
      }),
    ).toMatchObject({ ok: false, error: { code: "invalid_request" } });

    expect(
      resolveEditedParents({
        threadId,
        nodeId: id("a"),
        existingParents: [id("r1")],
        nodes: graph,
        parentIds: [id("c")],
      }),
    ).toMatchObject({ ok: false, error: { code: "invalid_request" } });

    expect(
      resolveEditedParents({
        threadId,
        nodeId: id("a"),
        existingParents: [id("r1")],
        nodes: graph,
        addParentIds: [id("missing")],
      }),
    ).toMatchObject({ ok: false, error: { code: "not_found" } });
  });
});

function updated(
  nodeId: string,
  parents: ReadonlyArray<string>,
  editedFromId: string | null = null,
  consolidatedById: string | null = null,
  consolidatedFromIds: ReadonlyArray<string> = [],
) {
  return {
    id: id(nodeId),
    parents: parents.map(id),
    editedFromId: editedFromId ? id(editedFromId) : null,
    consolidatedById: consolidatedById ? id(consolidatedById) : null,
    consolidatedFromIds: consolidatedFromIds.map(id),
  };
}

describe("planTreeChatDeletion", () => {
  it("splices surviving children through single and multi-hop deleted ancestors without duplicates", () => {
    const graph = [
      node("a", 1),
      node("b", 2, ["a"]),
      node("c", 3, ["b"]),
      node("d", 4, ["c"]),
      node("e", 5, ["a", "b"]),
    ];

    const plan = planTreeChatDeletion({
      threadId,
      targetIds: [id("b"), id("c")],
      cascade: false,
      nodes: graph,
    });

    expect(plan).toEqual({
      ok: true,
      value: {
        deletedIds: [id("b"), id("c")],
        updatedNodes: [updated("d", ["a"]), updated("e", ["a"])],
      },
    });
  });

  it("promotes children of deleted roots to root cards and splices multi-parent merge cards in order", () => {
    const graph = [
      node("r1", 1),
      node("r2", 2),
      node("m", 3, ["r1", "r2"]),
      node("child", 4, ["m"]),
      node("rootOnly", 5),
      node("underRootOnly", 6, ["rootOnly"]),
    ];

    const plan = planTreeChatDeletion({
      threadId,
      targetIds: [id("m"), id("rootOnly")],
      cascade: false,
      nodes: graph,
    });

    expect(plan).toEqual({
      ok: true,
      value: {
        deletedIds: [id("m"), id("rootOnly")],
        updatedNodes: [updated("child", ["r1", "r2"]), updated("underRootOnly", [])],
      },
    });
  });

  it("cascades across exclusive subtrees and internal diamonds while preserving shared merge cards", () => {
    const graph = [
      node("r1", 1),
      node("r2", 2),
      node("a", 3, ["r1"]),
      node("a1", 4, ["a"]),
      node("a2", 5, ["a"]),
      node("innerDiamond", 6, ["a1", "a2"]),
      node("b", 7, ["r2"]),
      node("sharedMerge", 8, ["a", "b"]),
      node("afterMerge", 9, ["sharedMerge"]),
    ];

    const plan = planTreeChatDeletion({
      threadId,
      targetIds: [id("a")],
      cascade: true,
      nodes: graph,
    });

    expect(plan).toEqual({
      ok: true,
      value: {
        deletedIds: [id("a"), id("a1"), id("a2"), id("innerDiamond")],
        updatedNodes: [updated("sharedMerge", ["b"])],
      },
    });

    // Deleting both A and B with cascade removes the merge card and its descendants too.
    const bothDeleted = planTreeChatDeletion({
      threadId,
      targetIds: [id("a"), id("b")],
      cascade: true,
      nodes: graph,
    });

    expect(bothDeleted).toEqual({
      ok: true,
      value: {
        deletedIds: [
          id("a"),
          id("a1"),
          id("a2"),
          id("innerDiamond"),
          id("b"),
          id("sharedMerge"),
          id("afterMerge"),
        ],
        updatedNodes: [],
      },
    });
  });

  it("clears editedFromId on surviving siblings and rejects empty or missing targets", () => {
    const graph = [node("r", 1), node("orig", 2, ["r"]), node("sibling", 3, ["r"], "orig")];

    expect(
      planTreeChatDeletion({
        threadId,
        targetIds: [id("orig")],
        cascade: false,
        nodes: graph,
      }),
    ).toEqual({
      ok: true,
      value: {
        deletedIds: [id("orig")],
        updatedNodes: [updated("sibling", ["r"])],
      },
    });

    expect(
      planTreeChatDeletion({
        threadId,
        targetIds: [],
        cascade: false,
        nodes: graph,
      }),
    ).toMatchObject({ ok: false, error: { code: "invalid_request" } });

    expect(
      planTreeChatDeletion({
        threadId,
        targetIds: [id("orig"), id("missing")],
        cascade: false,
        nodes: graph,
      }),
    ).toMatchObject({ ok: false, error: { code: "not_found" } });
  });

  it("cascades consolidated hidden sources transitively and rewires surviving shared merges", () => {
    const graph = [
      node("root", 1),
      node("left", 2, ["root"], null, "cons"),
      node("leftLeaf", 3, ["left"], null, "cons"),
      node("right", 4, ["root"]),
      node("cons", 5, ["root"]),
      node("exclusiveAfterHidden", 6, ["leftLeaf"]),
      node("sharedMerge", 7, ["leftLeaf", "right"], "left"),
    ];

    expect(
      planTreeChatDeletion({
        threadId,
        targetIds: [id("cons")],
        cascade: true,
        nodes: graph,
      }),
    ).toEqual({
      ok: true,
      value: {
        deletedIds: [id("left"), id("leftLeaf"), id("cons"), id("exclusiveAfterHidden")],
        updatedNodes: [updated("sharedMerge", ["right"])],
      },
    });
  });

  it("restores summary roots on non-cascade delete and avoids parent cycles", () => {
    const base = [
      node("root", 1),
      node("a", 2, ["root"], null, "s"),
      node("b", 3, ["a"], null, "s"),
      node("s", 4, ["root"], null, null, ["a", "b"]),
      node("follow", 5, ["s"]),
    ];
    expect(
      planTreeChatDeletion({ threadId, targetIds: [id("s")], cascade: false, nodes: base }),
    ).toEqual({
      ok: true,
      value: {
        deletedIds: [id("s")],
        updatedNodes: [updated("a", ["root"]), updated("b", ["a"]), updated("follow", ["a"])],
      },
    });

    const cycle = [base[0]!, node("a", 2, ["follow"], null, "s"), base[2]!, base[3]!, base[4]!];
    expect(
      planTreeChatDeletion({ threadId, targetIds: [id("s")], cascade: false, nodes: cycle }),
    ).toEqual({
      ok: true,
      value: {
        deletedIds: [id("s")],
        updatedNodes: [updated("a", ["follow"]), updated("b", ["a"]), updated("follow", ["root"])],
      },
    });

    const mutual = [
      node("r1", 1),
      node("r2", 2),
      node("a1", 3, ["f2"], null, "s1"),
      node("a2", 4, ["f1"], null, "s2"),
      node("s1", 5, ["r1"], null, null, ["a1"]),
      node("s2", 6, ["r2"], null, null, ["a2"]),
      node("f1", 7, ["s1"]),
      node("f2", 8, ["s2"]),
    ];
    expect(
      planTreeChatDeletion({
        threadId,
        targetIds: [id("s1"), id("s2")],
        cascade: false,
        nodes: mutual,
      }),
    ).toEqual({
      ok: true,
      value: {
        deletedIds: [id("s1"), id("s2")],
        updatedNodes: [
          updated("a1", ["f2"]),
          updated("a2", ["f1"]),
          updated("f1", ["a1"]),
          updated("f2", ["r2"]),
        ],
      },
    });
  });

  it("drops edges through deleted summaries and prevents visible cycles through hidden parents", () => {
    // F replies to S1, S1 hides A, A replies to S2, S2 hides B and replies to F.
    const chain = [
      node("r", 1),
      node("b", 2, ["r"], null, "s2"),
      node("s2", 3, ["f"], null, null, ["b"]),
      node("a", 4, ["s2"], null, "s1"),
      node("s1", 5, [], null, null, ["a"]),
      node("f", 6, ["s1"]),
    ];
    expect(
      planTreeChatDeletion({
        threadId,
        targetIds: [id("s1"), id("s2")],
        cascade: false,
        nodes: chain,
      }),
    ).toEqual({
      ok: true,
      value: {
        deletedIds: [id("s2"), id("s1")],
        updatedNodes: [updated("b", ["r"]), updated("a", ["b"]), updated("f", ["a"])],
      },
    });

    // S hides A, A's parent P is hidden by T, and T replies to S.
    const visibleCycle = [
      node("root", 1),
      node("p", 2, ["root"], null, "t"),
      node("a", 3, ["p"], null, "s"),
      node("s", 4, ["root"], null, null, ["a"]),
      node("t", 5, ["s"], null, null, ["p"]),
    ];
    expect(
      planTreeChatDeletion({
        threadId,
        targetIds: [id("s")],
        cascade: false,
        nodes: visibleCycle,
      }),
    ).toEqual({
      ok: true,
      value: {
        deletedIds: [id("s")],
        updatedNodes: [updated("a", ["p"]), updated("t", ["root"], null, null, ["p"])],
      },
    });

    // Editing parents also blocks cycles created through hidden parents mapped to visible summaries.
    expect(
      resolveEditedParents({
        threadId,
        nodeId: id("t"),
        existingParents: [id("root")],
        nodes: [
          node("root", 1),
          node("p", 2, ["root"], null, "t"),
          node("a", 3, ["p"]),
          node("t", 4, ["root"], null, null, ["p"]),
        ],
        addParentIds: [id("a")],
      }),
    ).toMatchObject({ ok: false, error: { code: "invalid_request" } });

    // Restoring a hidden card whose parent maps to a visible summary must not close a visible cycle
    // through existing surviving links (U -> T -> A -> U when S is deleted or expanded).
    const restoredCycle = [
      node("r", 1),
      node("p", 2, [], null, "t"),
      node("a", 3, ["p"], null, "s"),
      node("u", 4, ["a", "r"]),
      node("s", 5, ["r"], null, null, ["a"]),
      node("t", 6, ["u"], null, null, ["p"]),
    ];
    expect(
      planTreeChatDeletion({
        threadId,
        targetIds: [id("s")],
        cascade: false,
        nodes: restoredCycle,
      }),
    ).toEqual({
      ok: true,
      value: {
        deletedIds: [id("s")],
        updatedNodes: [updated("a", [])],
      },
    });
    expect(
      planTreeChatExpansion({
        threadId,
        nodeId: id("s"),
        nodes: restoredCycle,
      }),
    ).toEqual({
      ok: true,
      value: {
        restoredIds: [id("a")],
        updatedNodes: [
          {
            id: id("a"),
            parents: [],
            editedFromId: null,
            consolidatedById: null,
            consolidatedFromIds: [],
          },
        ],
      },
    });
  });
});
