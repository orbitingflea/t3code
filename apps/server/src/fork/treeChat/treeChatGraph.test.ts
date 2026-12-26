import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { TreeNodeId } from "@t3tools/contracts/fork/treeChat";
import { describe, expect, it } from "vite-plus/test";

import {
  planTreeChatDeletion,
  resolveEditedParents,
  selectNeighborhood,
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
        rewiredNodes: [
          { id: id("d"), parents: [id("a")], editedFromId: null },
          { id: id("e"), parents: [id("a")], editedFromId: null },
        ],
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
        rewiredNodes: [
          { id: id("child"), parents: [id("r1"), id("r2")], editedFromId: null },
          { id: id("underRootOnly"), parents: [], editedFromId: null },
        ],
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
        rewiredNodes: [{ id: id("sharedMerge"), parents: [id("b")], editedFromId: null }],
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
        rewiredNodes: [],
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
        rewiredNodes: [{ id: id("sibling"), parents: [id("r")], editedFromId: null }],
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
        rewiredNodes: [{ id: id("sharedMerge"), parents: [id("right")], editedFromId: null }],
      },
    });
  });

  it("rewires follow-up replies to the restored root on non-cascade deletion of a consolidated summary", () => {
    const graph = [
      node("parent", 1),
      node("origRoot", 2, ["parent"], null, "summary"),
      node("origChild", 3, ["origRoot"], null, "summary"),
      node("summary", 4, ["parent"], null, null, ["origRoot", "origChild"]),
      node("followUp", 5, ["summary"]),
      node("siblingOfSummary", 6, ["parent"], "summary"),
    ];

    expect(
      planTreeChatDeletion({
        threadId,
        targetIds: [id("summary")],
        cascade: false,
        nodes: graph,
      }),
    ).toEqual({
      ok: true,
      value: {
        deletedIds: [id("summary")],
        rewiredNodes: [
          { id: id("followUp"), parents: [id("origRoot")], editedFromId: null },
          { id: id("siblingOfSummary"), parents: [id("parent")], editedFromId: id("origRoot") },
        ],
      },
    });

    // Deleting both the summary and its restored root splices followUp to the surviving ancestor.
    expect(
      planTreeChatDeletion({
        threadId,
        targetIds: [id("summary"), id("origRoot")],
        cascade: false,
        nodes: graph,
      }),
    ).toEqual({
      ok: true,
      value: {
        deletedIds: [id("origRoot"), id("summary")],
        rewiredNodes: [
          { id: id("origChild"), parents: [id("parent")], editedFromId: null },
          { id: id("followUp"), parents: [id("parent")], editedFromId: null },
          { id: id("siblingOfSummary"), parents: [id("parent")], editedFromId: null },
        ],
      },
    });
  });

  it("selects ancestors, direct children, and recursive consolidated sources in selectNeighborhood", () => {
    const makeCard = (
      nodeId: string,
      seq: number,
      parents: ReadonlyArray<string> = [],
      consolidatedById?: string,
    ) => ({
      id: id(nodeId),
      threadId,
      parents: parents.map(id),
      role: "assistant" as const,
      text: nodeId,
      quote: null,
      sourceRunId: null,
      editedFromId: null,
      createdAt: "2026-12-26T00:00:00.000Z",
      seq,
      reactions: [],
      doneOverride: null,
      ...(consolidatedById ? { consolidatedById: id(consolidatedById) } : {}),
    });

    const cards = [
      makeCard("root", 1),
      makeCard("hiddenA", 2, ["root"], "innerSum"),
      makeCard("innerSum", 3, ["root"], "outerSum"),
      makeCard("outerSum", 4, ["root"]),
      makeCard("reply", 5, ["outerSum"]),
      makeCard("unrelated", 6),
    ];

    expect(selectNeighborhood(cards, id("outerSum")).map((n) => n.id)).toEqual([
      id("root"),
      id("hiddenA"),
      id("innerSum"),
      id("outerSum"),
      id("reply"),
    ]);
    expect(selectNeighborhood(cards, id("missing"))).toEqual([]);
  });
});
