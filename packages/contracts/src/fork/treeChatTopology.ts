import type {
  TreeChatDoneOverride,
  TreeChatNode,
  TreeChatReactionEmoji,
  TreeNodeId,
} from "./treeChat.ts";

const CONFIRM_SET: ReadonlySet<TreeChatReactionEmoji> = new Set(["👍", "👌", "✅"]);

export interface TreeChatNodeDoneState {
  readonly autoDone: boolean;
  readonly done: boolean;
  readonly manualOverride: TreeChatDoneOverride | null;
}

export interface OrderedTreeChatBranch {
  readonly node: TreeChatNode;
  readonly extraParentIds: ReadonlyArray<TreeNodeId>;
  readonly children: ReadonlyArray<OrderedTreeChatBranch>;
}

export const getTreeNodeUpdatedSeq = (n: Pick<TreeChatNode, "seq" | "updatedSeq">): number =>
  n.updatedSeq !== undefined && n.updatedSeq > n.seq ? n.updatedSeq : n.seq;

export const getTreeNodeConsolidatedFromIds = (
  n: Pick<TreeChatNode, "consolidatedFromIds">,
): ReadonlyArray<TreeNodeId> => n.consolidatedFromIds ?? [];

export const getTreeNodeConsolidatedById = (
  n: Pick<TreeChatNode, "consolidatedById">,
): TreeNodeId | null => n.consolidatedById ?? null;

export const isTreeNodeConsolidatedSummary = (
  n: Pick<TreeChatNode, "consolidatedFromIds">,
): boolean => (n.consolidatedFromIds?.length ?? 0) > 0;

export const isTreeNodeVisible = (n: Pick<TreeChatNode, "consolidatedById">): boolean =>
  (n.consolidatedById ?? null) === null;

const pushMap = <K, V>(m: Map<K, Array<V>>, k: K, v: V) => {
  const list = m.get(k) ?? [];
  list.push(v);
  m.set(k, list);
};

function resolveTopConsolidator(id: TreeNodeId, byId: ReadonlyMap<TreeNodeId, TreeChatNode>) {
  let cur = byId.get(id);
  let top: TreeNodeId | null = null;
  const seen = new Set<TreeNodeId>();
  while (cur) {
    const pid = getTreeNodeConsolidatedById(cur);
    if (!pid || seen.has(pid)) break;
    seen.add(pid);
    cur = byId.get(pid);
    if (cur) top = cur.id;
  }
  return top;
}

function resolveOrigRoot(node: TreeChatNode, byId: ReadonlyMap<TreeNodeId, TreeChatNode>) {
  let cur = node;
  const seen = new Set<TreeNodeId>([node.id]);
  while (true) {
    const rid = getTreeNodeConsolidatedFromIds(cur)[0];
    const next = rid && !seen.has(rid) ? byId.get(rid) : undefined;
    if (!next) return cur;
    seen.add(rid!);
    cur = next;
  }
}

export function projectVisibleTreeChatNodes(nodes: ReadonlyArray<TreeChatNode>) {
  const byId = new Map(nodes.map((n) => [n.id, n] as const));
  const byHidden = new Map<TreeNodeId, TreeNodeId>();
  for (const n of nodes) {
    if (!isTreeNodeVisible(n)) {
      const c = resolveTopConsolidator(n.id, byId);
      if (c) byHidden.set(n.id, c);
    }
  }
  const visibleNodes: Array<TreeChatNode> = [];
  const orderSeqById = new Map<TreeNodeId, number>();
  for (const n of nodes) {
    if (!isTreeNodeVisible(n)) continue;
    orderSeqById.set(n.id, resolveOrigRoot(n, byId).seq);
    const mapped = [...new Set(n.parents.map((p) => byHidden.get(p) ?? p))].filter((p) => {
      const t = byId.get(p);
      return p !== n.id && t !== undefined && isTreeNodeVisible(t);
    });
    const same = mapped.length === n.parents.length && mapped.every((p, i) => p === n.parents[i]);
    visibleNodes.push(same ? n : { ...n, parents: mapped });
  }
  return { nodes: visibleNodes, orderSeqById };
}

export function projectRawOriginalTreeChatNodes(nodes: ReadonlyArray<TreeChatNode>) {
  const byId = new Map(nodes.map((n) => [n.id, n] as const));
  const summaryToRoot = new Map<TreeNodeId, TreeNodeId>();
  for (const n of nodes) {
    if (!isTreeNodeConsolidatedSummary(n)) continue;
    const orig = resolveOrigRoot(n, byId);
    if (!isTreeNodeConsolidatedSummary(orig)) summaryToRoot.set(n.id, orig.id);
  }
  const consolidatedIntoById = new Map<TreeNodeId, TreeNodeId>();
  const rawNodes: Array<TreeChatNode> = [];
  const orderSeqById = new Map<TreeNodeId, number>();
  const repliedToConsolidationIdsById = new Map<TreeNodeId, ReadonlyArray<TreeNodeId>>();
  for (const n of nodes) {
    if (isTreeNodeConsolidatedSummary(n)) continue;
    const c = resolveTopConsolidator(n.id, byId);
    if (c) consolidatedIntoById.set(n.id, c);
    orderSeqById.set(n.id, n.seq);
    const sumParents = n.parents.filter((p) => summaryToRoot.has(p));
    if (sumParents.length > 0) repliedToConsolidationIdsById.set(n.id, sumParents);
    const mapped = [
      ...new Set(
        n.parents.flatMap((pid) => {
          const root = summaryToRoot.get(pid);
          if (root) return root === n.id ? [] : [root];
          const p = byId.get(pid);
          return pid !== n.id && p && !isTreeNodeConsolidatedSummary(p) ? [pid] : [];
        }),
      ),
    ];
    rawNodes.push({ ...n, parents: mapped, consolidatedById: null });
  }
  return { nodes: rawNodes, orderSeqById, consolidatedIntoById, repliedToConsolidationIdsById };
}

function buildChildGraph(nodes: ReadonlyArray<Pick<TreeChatNode, "id" | "parents">>) {
  const idSet = new Set(nodes.map((n) => n.id));
  const children = new Map<TreeNodeId, Array<TreeNodeId>>();
  const inDegree = new Map<TreeNodeId, number>();
  for (const n of nodes) {
    const valid = [...new Set(n.parents)].filter((id) => id !== n.id && idSet.has(id));
    inDegree.set(n.id, valid.length);
    for (const pid of valid) pushMap(children, pid, n.id);
  }
  return { idSet, children, inDegree };
}

export function collectExclusiveSubtreeIds(
  nodes: ReadonlyArray<Pick<TreeChatNode, "id" | "parents" | "seq">>,
  rootId: TreeNodeId,
): ReadonlyArray<TreeNodeId> {
  const sorted = [...nodes].sort((l, r) => l.seq - r.seq);
  const { idSet, children, inDegree } = buildChildGraph(sorted);
  if (!idSet.has(rootId)) return [];
  const included = new Set<TreeNodeId>([rootId]);
  const q: Array<TreeNodeId> = [rootId];
  for (let i = 0; i < q.length; i += 1) {
    for (const cid of children.get(q[i]!) ?? []) {
      if (included.has(cid)) continue;
      const next = (inDegree.get(cid) ?? 0) - 1;
      inDegree.set(cid, next);
      if (next === 0) {
        included.add(cid);
        q.push(cid);
      }
    }
  }
  return [rootId, ...sorted.filter((n) => n.id !== rootId && included.has(n.id)).map((n) => n.id)];
}

export function collectSubtreeReachableIds(
  nodes: ReadonlyArray<Pick<TreeChatNode, "id" | "parents">>,
  rootId: TreeNodeId,
): ReadonlyArray<TreeNodeId> {
  const { idSet, children } = buildChildGraph(nodes);
  if (!idSet.has(rootId)) return [];
  const seen = new Set<TreeNodeId>([rootId]);
  const out: Array<TreeNodeId> = [rootId];
  for (let i = 0; i < out.length; i += 1) {
    for (const cid of children.get(out[i]!) ?? []) {
      if (!seen.has(cid)) {
        seen.add(cid);
        out.push(cid);
      }
    }
  }
  return out;
}

export function computeTreeChatDoneStateMap(
  nodes: ReadonlyArray<TreeChatNode>,
): ReadonlyMap<TreeNodeId, TreeChatNodeDoneState> {
  const hasAsst = new Set<TreeNodeId>();
  const hasPlainUser = new Set<TreeNodeId>();
  for (const n of nodes) {
    if (n.role === "assistant") for (const p of n.parents) hasAsst.add(p);
    else if (!n.quote?.trim()) for (const p of n.parents) hasPlainUser.add(p);
  }
  return new Map(
    nodes.map((n) => {
      const autoDone =
        n.role === "user"
          ? hasAsst.has(n.id) || n.reactions.some((r) => r.actor === "assistant")
          : hasPlainUser.has(n.id) ||
            n.reactions.some((r) => r.actor === "user" && CONFIRM_SET.has(r.emoji));
      const manualOverride = n.doneOverride;
      return [
        n.id,
        {
          autoDone,
          done: manualOverride === "done" ? true : manualOverride === "undone" ? false : autoDone,
          manualOverride,
        },
      ] as const;
    }),
  );
}

export function orderTreeChatSiblings<T extends Pick<TreeChatNode, "id" | "seq" | "editedFromId">>(
  siblings: ReadonlyArray<T>,
  orderSeqById?: ReadonlyMap<TreeNodeId, number>,
): Array<T> {
  const keyOf = (n: T) => orderSeqById?.get(n.id) ?? n.seq;
  const bySeq = [...siblings].sort((l, r) => keyOf(l) - keyOf(r) || l.seq - r.seq);
  const ids = new Set(bySeq.map((n) => n.id));
  const editsByOrigin = new Map<TreeNodeId, Array<T>>();
  const base: Array<T> = [];
  for (const n of bySeq) {
    if (n.editedFromId && ids.has(n.editedFromId)) pushMap(editsByOrigin, n.editedFromId, n);
    else base.push(n);
  }
  const out: Array<T> = [];
  const emitted = new Set<TreeNodeId>();
  const append = (start: T) => {
    const stack = [start];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (emitted.has(cur.id)) continue;
      emitted.add(cur.id);
      out.push(cur);
      const edits = editsByOrigin.get(cur.id);
      if (edits) for (let i = edits.length - 1; i >= 0; i -= 1) stack.push(edits[i]!);
    }
  };
  for (const n of base) append(n);
  for (const n of bySeq) append(n);
  return out;
}

function computeDagRank(
  compNodes: ReadonlyArray<TreeChatNode>,
  validParents: ReadonlyMap<TreeNodeId, ReadonlyArray<TreeNodeId>>,
  orderSeq: ReadonlyMap<TreeNodeId, number>,
) {
  const depthById = new Map<TreeNodeId, number>();
  const getDepth = (id: TreeNodeId, st: Set<TreeNodeId>): number => {
    const c = depthById.get(id);
    if (c !== undefined) return c;
    if (st.has(id)) return 0;
    st.add(id);
    let maxP = -1;
    for (const pid of validParents.get(id) ?? []) maxP = Math.max(maxP, getDepth(pid, st));
    st.delete(id);
    const d = maxP + 1;
    depthById.set(id, d);
    return d;
  };
  let maxD = 0;
  for (const n of compNodes) maxD = Math.max(maxD, getDepth(n.id, new Set()));
  const layers: Array<Array<TreeChatNode>> = Array.from({ length: maxD + 1 }, () => []);
  for (const n of compNodes) layers[depthById.get(n.id) ?? 0]!.push(n);

  const rankById = new Map<TreeNodeId, number>();
  orderTreeChatSiblings(layers[0]!, orderSeq).forEach((n, i) => rankById.set(n.id, i));
  const avg = (ids: ReadonlyArray<TreeNodeId>) => {
    const vs = ids.flatMap((id) => (rankById.has(id) ? [rankById.get(id)!] : []));
    return vs.length > 0 ? vs.reduce((a, b) => a + b, 0) / vs.length : Number.POSITIVE_INFINITY;
  };
  for (let d = 1; d <= maxD; d += 1) {
    const ord = orderTreeChatSiblings(layers[d]!, orderSeq);
    const byId = new Map(ord.map((n) => [n.id, n] as const));
    const sibRank = new Map(ord.map((n, i) => [n.id, i] as const));
    const key = new Map(
      ord.map((n) => {
        let a = n;
        const seen = new Set<TreeNodeId>([a.id]);
        while (a.editedFromId && byId.has(a.editedFromId) && !seen.has(a.editedFromId)) {
          seen.add(a.editedFromId);
          a = byId.get(a.editedFromId)!;
        }
        return [n.id, avg(validParents.get(a.id) ?? [])] as const;
      }),
    );
    [...ord]
      .sort((l, r) => key.get(l.id)! - key.get(r.id)! || sibRank.get(l.id)! - sibRank.get(r.id)!)
      .forEach((n, i) => rankById.set(n.id, i));
  }
  return rankById;
}

export function buildOrderedTreeChatTopology(
  nodes: ReadonlyArray<TreeChatNode>,
  orderSeqById?: ReadonlyMap<TreeNodeId, number>,
): { readonly roots: ReadonlyArray<OrderedTreeChatBranch> } {
  if (nodes.length === 0) return { roots: [] };
  const orderSeq = new Map(nodes.map((n) => [n.id, orderSeqById?.get(n.id) ?? n.seq]));
  const sorted = [...nodes].sort(
    (l, r) => orderSeq.get(l.id)! - orderSeq.get(r.id)! || l.seq - r.seq,
  );
  const byId = new Map(sorted.map((n) => [n.id, n] as const));
  const validParents = new Map<TreeNodeId, ReadonlyArray<TreeNodeId>>(
    sorted.map((n) => [n.id, [...new Set(n.parents)].filter((p) => p !== n.id && byId.has(p))]),
  );
  const makeUf = () => {
    const p = new Map<TreeNodeId, TreeNodeId>();
    const find = (id: TreeNodeId): TreeNodeId => {
      let r = id;
      while (p.has(r) && p.get(r) !== r) r = p.get(r)!;
      for (let c = id; c !== r;) {
        const next = p.get(c)!;
        p.set(c, r);
        c = next;
      }
      return r;
    };
    return {
      find,
      union: (a: TreeNodeId, b: TreeNodeId) => {
        const ra = find(a);
        const rb = find(b);
        if (ra !== rb) p.set(rb, ra);
      },
    };
  };
  const treeUf = makeUf();
  const wccUf = makeUf();
  const primaryParent = new Map<TreeNodeId, TreeNodeId | null>();
  const extraParents = new Map<TreeNodeId, ReadonlyArray<TreeNodeId>>();
  for (const n of sorted) {
    let chosen: TreeNodeId | null = null;
    const extras: Array<TreeNodeId> = [];
    for (const pid of validParents.get(n.id) ?? []) {
      wccUf.union(n.id, pid);
      if (chosen === null && treeUf.find(n.id) !== treeUf.find(pid)) {
        chosen = pid;
        treeUf.union(n.id, pid);
      } else if (pid !== chosen) extras.push(pid);
    }
    primaryParent.set(n.id, chosen);
    if (extras.length > 0) extraParents.set(n.id, extras);
  }
  const compMap = new Map<TreeNodeId, Array<TreeChatNode>>();
  for (const n of sorted) pushMap(compMap, wccUf.find(n.id), n);
  const repToComp = new Map<TreeNodeId, Array<TreeChatNode>>();
  const reps = [...compMap.values()].map((comp) => {
    const rep = comp.find((n) => (validParents.get(n.id)?.length ?? 0) === 0) ?? comp[0]!;
    repToComp.set(rep.id, comp);
    return rep;
  });
  const orderedRoots: Array<TreeChatNode> = [];
  const childrenByParent = new Map<TreeNodeId, ReadonlyArray<TreeNodeId>>();
  for (const rep of orderTreeChatSiblings(reps, orderSeq)) {
    const comp = repToComp.get(rep.id)!;
    const dagRank = comp.some((n) => (validParents.get(n.id)?.length ?? 0) > 1)
      ? computeDagRank(comp, validParents, orderSeq)
      : null;
    const cRoots: Array<TreeChatNode> = [];
    const cChildren = new Map<TreeNodeId, Array<TreeChatNode>>();
    for (const n of comp) {
      const pid = primaryParent.get(n.id) ?? null;
      if (pid === null) cRoots.push(n);
      else pushMap(cChildren, pid, n);
    }
    const sortGroup = (g: ReadonlyArray<TreeChatNode>) => {
      const base = orderTreeChatSiblings(g, orderSeq);
      if (!dagRank) return base;
      const fb = new Map(base.map((n, i) => [n.id, i] as const));
      return [...base].sort(
        (l, r) =>
          (dagRank.get(l.id) ?? Infinity) - (dagRank.get(r.id) ?? Infinity) ||
          fb.get(l.id)! - fb.get(r.id)!,
      );
    };
    orderedRoots.push(...sortGroup(cRoots));
    for (const [pid, ch] of cChildren)
      childrenByParent.set(
        pid,
        sortGroup(ch).map((c) => c.id),
      );
  }
  const visited = new Set<TreeNodeId>();
  const build = (id: TreeNodeId): OrderedTreeChatBranch => {
    visited.add(id);
    return {
      node: byId.get(id)!,
      extraParentIds: extraParents.get(id) ?? [],
      children: (childrenByParent.get(id) ?? []).flatMap((cid) =>
        !visited.has(cid) && byId.has(cid) ? [build(cid)] : [],
      ),
    };
  };
  return { roots: orderedRoots.filter((r) => !visited.has(r.id)).map((r) => build(r.id)) };
}
