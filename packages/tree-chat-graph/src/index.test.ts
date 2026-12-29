import { describe, expect, it } from "vite-plus/test";

import {
  advanceSequence,
  cardEffectiveSeq,
  type GraphNodeInput,
  isAfterSeq,
  mergeStoredSequence,
  planConsolidationCore,
  planDeletionCore,
  planExpansionCore,
  resolveEditedParentsCore,
  sequenceFloor,
} from "./index.ts";

function node(
  id: string,
  seq: number,
  parents: ReadonlyArray<string> = [],
  editedFromId: string | null = null,
  consolidatedById: string | null = null,
  consolidatedFromIds?: ReadonlyArray<string>,
): GraphNodeInput {
  return {
    id,
    seq,
    parents,
    editedFromId,
    consolidatedById,
    ...(consolidatedFromIds === undefined ? {} : { consolidatedFromIds }),
  };
}

function hasCycle(edges: ReadonlyArray<readonly [string, string]>): boolean {
  const children = new Map<string, Array<string>>();
  const nodes = new Set<string>();
  for (const [from, to] of edges) {
    nodes.add(from);
    nodes.add(to);
    const list = children.get(from) ?? [];
    list.push(to);
    children.set(from, list);
  }
  const state = new Map<string, number>();
  const dfs = (u: string): boolean => {
    state.set(u, 1);
    for (const v of children.get(u) ?? []) {
      const s = state.get(v) ?? 0;
      if (s === 1) return true;
      if (s === 0 && dfs(v)) return true;
    }
    state.set(u, 2);
    return false;
  };
  for (const u of nodes) {
    if ((state.get(u) ?? 0) === 0 && dfs(u)) return true;
  }
  return false;
}

function projectVisibleEdges(
  nodes: ReadonlyArray<{
    readonly id: string;
    readonly parents: ReadonlyArray<string>;
    readonly consolidatedById: string | null;
  }>,
): Array<readonly [string, string]> {
  const byId = new Map(nodes.map((n) => [n.id, n] as const));
  const topVis = (id: string): string | null => {
    let cur = byId.get(id);
    if (!cur) return null;
    if (cur.consolidatedById === null) return cur.id;
    let top: string | null = null;
    const seen = new Set<string>([cur.id]);
    while (cur?.consolidatedById) {
      const nextId = cur.consolidatedById;
      if (seen.has(nextId)) break;
      seen.add(nextId);
      cur = byId.get(nextId);
      if (cur) top = cur.id;
    }
    return top;
  };
  const edges: Array<readonly [string, string]> = [];
  for (const n of nodes) {
    if (n.consolidatedById !== null) continue;
    for (const p of n.parents) {
      const vp = topVis(p);
      if (vp !== null && vp !== n.id && byId.get(vp)?.consolidatedById === null) {
        edges.push([vp, n.id]);
      }
    }
  }
  return edges;
}

describe("sequence floor core", () => {
  it("never reports a stale floor when stored row lags behind a card seq or updated_seq (#2261)", () => {
    expect(cardEffectiveSeq(3, null)).toBe(3);
    expect(cardEffectiveSeq(3, 2)).toBe(3);
    expect(cardEffectiveSeq(3, 10)).toBe(10);

    expect(sequenceFloor(5, 10)).toBe(10);
    expect(sequenceFloor(null, 10)).toBe(10);
    expect(sequenceFloor(12, 10)).toBe(12);

    const next = advanceSequence(5, 10);
    expect(next).toBe(11);
    expect(mergeStoredSequence(5, next)).toBe(11);
    expect(isAfterSeq(next, null, 10)).toBe(true);
    expect(isAfterSeq(3, next, 10)).toBe(true);
    expect(isAfterSeq(3, 10, 10)).toBe(false);
  });

  it("stays strictly monotonic when deleting all cards", () => {
    const before = sequenceFloor(null, 7);
    const next = advanceSequence(null, 7);
    const storedAfter = mergeStoredSequence(null, next);
    const afterEmpty = sequenceFloor(storedAfter, 0);
    expect(before).toBe(7);
    expect(afterEmpty).toBe(8);
    expect(afterEmpty).toBeGreaterThan(before);
  });

  it("rejects inputs that would exceed safe integers or wrap 64-bit WebAssembly values", () => {
    expect(advanceSequence(Number.MAX_SAFE_INTEGER - 1, 0)).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => advanceSequence(Number.MAX_SAFE_INTEGER, 0)).toThrow(
      "Tree Chat sequence counter exceeded Number.MAX_SAFE_INTEGER.",
    );
    expect(() => advanceSequence(0, Number.MAX_SAFE_INTEGER)).toThrow(
      "Tree Chat sequence counter exceeded Number.MAX_SAFE_INTEGER.",
    );
    expect(() => advanceSequence(2 ** 63, 0)).toThrow(
      "Tree Chat sequence counter exceeded Number.MAX_SAFE_INTEGER.",
    );
    expect(() => advanceSequence(2 ** 64, 0)).toThrow(
      "Tree Chat sequence counter exceeded Number.MAX_SAFE_INTEGER.",
    );
    expect(() => advanceSequence(0, 2 ** 64)).toThrow(
      "Tree Chat sequence counter exceeded Number.MAX_SAFE_INTEGER.",
    );
  });
});

describe("tree chat graph core", () => {
  it("excludes edges through deleted summaries so valid surviving links succeed (#2262)", () => {
    // F replies to S1, S1 hides A, A replies to S2, S2 hides B and replies to F.
    // Deleting both S1 and S2 rewires A -> B and must allow A -> F without leaving F parentless.
    const graph = [
      node("r", 1),
      node("b", 2, ["r"], null, "s2"),
      node("s2", 3, ["f"], null, null, ["b"]),
      node("a", 4, ["s2"], null, "s1"),
      node("s1", 5, [], null, null, ["a"]),
      node("f", 6, ["s1"]),
    ];

    const plan = planDeletionCore({ targetIds: ["s1", "s2"], cascade: false, nodes: graph });
    expect(plan).toEqual({
      ok: true,
      value: {
        deletedIds: ["s2", "s1"],
        updatedNodes: [
          {
            id: "b",
            parents: ["r"],
            editedFromId: null,
            consolidatedById: null,
            consolidatedFromIds: [],
          },
          {
            id: "a",
            parents: ["b"],
            editedFromId: null,
            consolidatedById: null,
            consolidatedFromIds: [],
          },
          {
            id: "f",
            parents: ["a"],
            editedFromId: null,
            consolidatedById: null,
            consolidatedFromIds: [],
          },
        ],
      },
    });
  });

  it("blocks visible canvas cycles through hidden parents mapped to surviving summaries (#2263)", () => {
    // Summary S hides A, A's parent P is hidden by summary T, and T replies to S.
    // Deleting S must NOT link T under A because A visibly appears under T (via hidden P).
    const graph = [
      node("root", 1),
      node("p", 2, ["root"], null, "t"),
      node("a", 3, ["p"], null, "s"),
      node("s", 4, ["root"], null, null, ["a"]),
      node("t", 5, ["s"], null, null, ["p"]),
    ];

    const plan = planDeletionCore({ targetIds: ["s"], cascade: false, nodes: graph });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.value.deletedIds).toEqual(["s"]);
    expect(plan.value.updatedNodes).toEqual([
      {
        id: "a",
        parents: ["p"],
        editedFromId: null,
        consolidatedById: null,
        consolidatedFromIds: [],
      },
      {
        id: "t",
        parents: ["root"],
        editedFromId: null,
        consolidatedById: null,
        consolidatedFromIds: ["p"],
      },
    ]);

    const byId = new Map(plan.value.updatedNodes.map((u) => [u.id, u] as const));
    const surviving = graph
      .filter((n) => !plan.value.deletedIds.includes(n.id))
      .map((n) => {
        const upd = byId.get(n.id);
        return {
          id: n.id,
          parents: upd ? upd.parents : n.parents,
          consolidatedById: upd ? upd.consolidatedById : (n.consolidatedById ?? null),
        };
      });
    const rawEdges = surviving.flatMap((n) => n.parents.map((p) => [p, n.id] as const));
    const visEdges = projectVisibleEdges(surviving);
    expect(hasCycle(rawEdges)).toBe(false);
    expect(hasCycle(visEdges)).toBe(false);
  });

  it("rejects parent edits that would create a cycle on the visible canvas (#2263)", () => {
    // P is hidden by T; visible A has parent P (so visibly T -> A).
    // Editing T to have parent A would create visible cycle T -> A -> T.
    const graph = [
      node("root", 1),
      node("p", 2, ["root"], null, "t"),
      node("a", 3, ["p"]),
      node("t", 4, ["root"], null, null, ["p"]),
    ];

    expect(
      resolveEditedParentsCore({
        nodeId: "t",
        existingParents: ["root"],
        nodes: graph,
        addParentIds: ["a"],
      }),
    ).toEqual({ ok: false, error: { code: "cycle", id: "a" } });
  });

  it("allows linking a hidden card to its own visible summary and preserves it across unrelated deletes", () => {
    const graph = [
      node("root", 1),
      node("h", 2, ["root"], null, "s"),
      node("s", 3, ["root"], null, null, ["h"]),
      node("unrelated", 4, ["root"]),
    ];

    expect(
      resolveEditedParentsCore({
        nodeId: "s",
        existingParents: ["root"],
        nodes: graph,
        addParentIds: ["h"],
      }),
    ).toEqual({ ok: true, value: ["root", "h"] });

    const withLink = [
      node("root", 1),
      node("h", 2, ["root"], null, "s"),
      node("s", 3, ["root", "h"], null, null, ["h"]),
      node("unrelated", 4, ["root"]),
    ];
    const plan = planDeletionCore({
      targetIds: ["unrelated"],
      cascade: false,
      nodes: withLink,
    });
    expect(plan).toEqual({
      ok: true,
      value: {
        deletedIds: ["unrelated"],
        updatedNodes: [],
      },
    });
  });

  it("commits ordinary splices before summary root restoration when deleting a summary and ordinary card together", () => {
    const graph = [
      node("r", 1),
      node("s", 2, ["r"], null, null, ["a"]),
      node("p", 3, ["s"]),
      node("d", 4, ["p"]),
      node("a", 5, ["d"], null, "s"),
    ];

    const plan = planDeletionCore({
      targetIds: ["s", "d"],
      cascade: false,
      nodes: graph,
    });
    expect(plan).toEqual({
      ok: true,
      value: {
        deletedIds: ["s", "d"],
        updatedNodes: [
          {
            id: "p",
            parents: ["r"],
            editedFromId: null,
            consolidatedById: null,
            consolidatedFromIds: [],
          },
          {
            id: "a",
            parents: ["p"],
            editedFromId: null,
            consolidatedById: null,
            consolidatedFromIds: [],
          },
        ],
      },
    });
  });

  it("plans consolidation and expansion cleanly while preserving shared merges and avoiding cycles", () => {
    const graph = [
      node("root", 1),
      node("left", 2, ["root"]),
      node("leftLeaf", 3, ["left"]),
      node("right", 4, ["root"]),
      node("shared", 5, ["leftLeaf", "right"]),
    ];

    const cons = planConsolidationCore({ rootNodeId: "left", nodes: graph });
    expect(cons).toEqual({
      ok: true,
      value: {
        summaryParents: ["root"],
        hiddenIds: ["left", "leftLeaf"],
      },
    });

    const afterCons = [
      node("root", 1),
      node("left", 2, ["root"], "sum", "sum"),
      node("leftLeaf", 3, ["left"], null, "sum"),
      node("right", 4, ["root"]),
      node("shared", 5, ["leftLeaf", "right"]),
      node("sum", 6, ["root"], null, null, ["left", "leftLeaf"]),
      node("follow", 7, ["sum"]),
      node("sibling", 8, ["root"], "sum"),
    ];

    const expanded = planExpansionCore({ nodeId: "sum", nodes: afterCons });
    expect(expanded.ok).toBe(true);
    if (!expanded.ok) return;
    expect(expanded.value.restoredIds).toEqual(["left", "leftLeaf"]);
    const byId = new Map(expanded.value.updatedNodes.map((u) => [u.id, u] as const));
    expect(byId.get("left")?.editedFromId).toBeNull();
    expect(byId.get("left")?.consolidatedById).toBeNull();
    expect(byId.get("sibling")?.editedFromId).toBe("left");
    expect(byId.get("follow")?.parents).toEqual(["left"]);
  });

  it("maintains both raw and visible acyclicity across randomized consolidation/deletion topologies", () => {
    let seed = 0x12345678;
    const nextInt = (max: number) => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed % max;
    };

    for (let trial = 0; trial < 40; trial += 1) {
      const count = 6;
      const nodes: Array<{
        id: string;
        seq: number;
        parents: Array<string>;
        consolidatedById: string | null;
        consolidatedFromIds: Array<string>;
      }> = [];
      for (let i = 0; i < count; i += 1) {
        const parents: Array<string> = [];
        for (let p = 0; p < i; p += 1) {
          if (nextInt(3) === 0) parents.push(`n${p}`);
        }
        nodes.push({
          id: `n${i}`,
          seq: i + 1,
          parents,
          consolidatedById: null,
          consolidatedFromIds: [],
        });
      }
      // Attach two summaries hiding random earlier nodes.
      const s1Hidden = `n${nextInt(3)}`;
      const s2Hidden = `n${3 + nextInt(3)}`;
      const s1Parents = nextInt(2) === 0 ? [`n${nextInt(count)}`] : [];
      const s2Parents = nextInt(2) === 0 ? ["s1"] : [`n${nextInt(count)}`];
      nodes.find((n) => n.id === s1Hidden)!.consolidatedById = "s1";
      nodes.find((n) => n.id === s2Hidden)!.consolidatedById = "s2";
      nodes.push({
        id: "s1",
        seq: count + 1,
        parents: s1Parents.filter((p) => p !== s1Hidden),
        consolidatedById: null,
        consolidatedFromIds: [s1Hidden],
      });
      nodes.push({
        id: "s2",
        seq: count + 2,
        parents: s2Parents.filter((p) => p !== s2Hidden),
        consolidatedById: null,
        consolidatedFromIds: [s2Hidden],
      });
      // Add follow-up nodes replying to s1 and s2.
      nodes.push({
        id: "f1",
        seq: count + 3,
        parents: ["s1"],
        consolidatedById: null,
        consolidatedFromIds: [],
      });
      nodes.push({
        id: "f2",
        seq: count + 4,
        parents: ["s2"],
        consolidatedById: null,
        consolidatedFromIds: [],
      });

      const initialRaw = nodes.flatMap((n) => n.parents.map((p) => [p, n.id] as const));
      const initialVis = projectVisibleEdges(nodes);
      if (hasCycle(initialRaw) || hasCycle(initialVis)) continue;

      const targetIds = trial % 2 === 0 ? ["s1"] : ["s1", "s2"];
      const plan = planDeletionCore({ targetIds, cascade: false, nodes });
      expect(plan.ok).toBe(true);
      if (!plan.ok) continue;

      const byId = new Map(plan.value.updatedNodes.map((u) => [u.id, u] as const));
      const surviving = nodes
        .filter((n) => !plan.value.deletedIds.includes(n.id))
        .map((n) => {
          const upd = byId.get(n.id);
          return {
            id: n.id,
            parents: upd ? upd.parents : n.parents,
            consolidatedById: upd ? upd.consolidatedById : n.consolidatedById,
          };
        });
      const rawEdges = surviving.flatMap((n) => n.parents.map((p) => [p, n.id] as const));
      const visEdges = projectVisibleEdges(surviving);
      expect(hasCycle(rawEdges)).toBe(false);
      expect(hasCycle(visEdges)).toBe(false);
    }
  });

  it("handles large graphs cleanly for non-cascade delete, cascade delete, consolidation, and expansion", () => {
    const count = 1000;
    const chain: Array<GraphNodeInput> = [];
    for (let i = 0; i < count; i += 1) {
      chain.push(node(`n${i}`, i + 1, i === 0 ? [] : [`n${i - 1}`]));
    }

    const leafDelete = planDeletionCore({
      targetIds: [`n${count - 1}`],
      cascade: false,
      nodes: chain,
    });
    expect(leafDelete).toEqual({
      ok: true,
      value: { deletedIds: [`n${count - 1}`], updatedNodes: [] },
    });

    const cascadeDelete = planDeletionCore({
      targetIds: ["n1"],
      cascade: true,
      nodes: chain,
    });
    expect(cascadeDelete.ok).toBe(true);
    if (cascadeDelete.ok) {
      expect(cascadeDelete.value.deletedIds).toHaveLength(count - 1);
      expect(cascadeDelete.value.updatedNodes).toEqual([]);
    }

    const cons = planConsolidationCore({ rootNodeId: "n1", nodes: chain });
    expect(cons.ok).toBe(true);
    if (cons.ok) {
      expect(cons.value.summaryParents).toEqual(["n0"]);
      expect(cons.value.hiddenIds).toHaveLength(count - 1);
    }

    const consolidatedChain: Array<GraphNodeInput> = [
      node("n0", 1),
      ...Array.from({ length: count - 1 }, (_, idx) => {
        const i = idx + 1;
        return node(`n${i}`, i + 1, [`n${i - 1}`], i === 1 ? "sum" : null, "sum");
      }),
      node(
        "sum",
        count + 1,
        ["n0"],
        null,
        null,
        Array.from({ length: count - 1 }, (_, idx) => `n${idx + 1}`),
      ),
    ];
    const expanded = planExpansionCore({ nodeId: "sum", nodes: consolidatedChain });
    expect(expanded.ok).toBe(true);
    if (expanded.ok) {
      expect(expanded.value.restoredIds).toHaveLength(count - 1);
    }

    const fanout = 500;
    const starWithDescendants: Array<GraphNodeInput> = [node("root", 1), node("mid", 2, ["root"])];
    let seq = 3;
    for (let i = 0; i < fanout; i += 1) {
      starWithDescendants.push(node(`c${i}`, seq++, ["mid"]));
      starWithDescendants.push(node(`g${i}`, seq++, [`c${i}`]));
    }
    const spliceStar = planDeletionCore({
      targetIds: ["mid"],
      cascade: false,
      nodes: starWithDescendants,
    });
    expect(spliceStar.ok).toBe(true);
    if (spliceStar.ok) {
      expect(spliceStar.value.deletedIds).toEqual(["mid"]);
      expect(spliceStar.value.updatedNodes).toHaveLength(fanout);
      expect(spliceStar.value.updatedNodes.every((u) => u.parents.join(",") === "root")).toBe(true);
    }
  });
});
