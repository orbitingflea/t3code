import {
  buildOrderedTreeChatTopology,
  computeTreeChatDoneStateMap,
  getTreeNodeConsolidatedFromIds,
  isTreeNodeConsolidatedSummary,
  type OrderedTreeChatBranch,
  projectRawOriginalTreeChatNodes,
  projectVisibleTreeChatNodes,
  type TreeChatNodeDoneState,
} from "@t3tools/contracts/fork/treeChatTopology";
import type {
  TreeChatNode,
  TreeChatSnapshot,
  TreeChatViewportState,
  TreeNodeId,
} from "@t3tools/contracts/fork/treeChat";

import { formatTreeChatNodeText } from "@t3tools/shared/fork/voiceTranscription";

const TITLE_MAX = 96;

export type TreeChatOutlineResult = ReturnType<typeof buildTreeChatOutline>;

function extractTitle(text: string): string {
  const noFence = text.replace(/```([^\n`]*)\n[\s\S]*?```/g, (_m, info: string) => {
    const k = (info.split(/\s+/)[0] ?? "").trim().toLowerCase();
    return ` ${k === "tree-chart" ? "[chart]" : k === "mermaid" ? "[diagram]" : k === "diff" ? "[diff]" : k ? `[${k} block]` : "[code block]"} `;
  });
  const line = noFence
    .split(/\r?\n/)
    .map((l) =>
      l
        .replace(/!\[([^\]]*)\]\([^)]+\)/g, (_m, a: string) =>
          a.trim() ? `[image: ${a.trim()}]` : "[image]",
        )
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .replace(/^(?:#{1,6}|>|[-*+])\s+/, "")
        .replace(/[*_`~]/g, "")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .find(Boolean);
  const raw = line ?? noFence.replace(/\s+/g, " ").trim();
  return raw.length <= TITLE_MAX ? raw : `${raw.slice(0, TITLE_MAX - 1)}…`;
}

const fmtRx = (n: TreeChatNode) => n.reactions.map((r) => `${r.actor}:${r.emoji}`);

function findBranch(
  bs: ReadonlyArray<OrderedTreeChatBranch>,
  id: TreeNodeId,
): OrderedTreeChatBranch | null {
  for (const b of bs) {
    if (b.node.id === id) return b;
    const hit = findBranch(b.children, id);
    if (hit) return hit;
  }
  return null;
}

export function buildTreeChatOutline(input: {
  readonly snapshot: TreeChatSnapshot;
  readonly viewport: TreeChatViewportState | null;
  readonly branchRootId?: TreeNodeId | undefined;
  readonly viewportOnly?: boolean | undefined;
}) {
  const { snapshot, viewport, branchRootId, viewportOnly = false } = input;
  const visible = projectVisibleTreeChatNodes(snapshot.nodes);
  const doneById = computeTreeChatDoneStateMap(visible.nodes);
  const topo = buildOrderedTreeChatTopology(visible.nodes, visible.orderSeqById);
  const visIds = new Set(visible.nodes.map((n) => n.id));
  const vp: TreeChatViewportState | null = viewport
    ? {
        focusedNodeId:
          viewport.focusedNodeId && visIds.has(viewport.focusedNodeId)
            ? viewport.focusedNodeId
            : null,
        visibleNodeIds: viewport.visibleNodeIds.filter((id) => visIds.has(id)),
        viewMode: viewport.viewMode,
        updatedAt: viewport.updatedAt,
      }
    : null;
  const vpSet = new Set(vp?.visibleNodeIds ?? []);
  const undoneCount = visible.nodes.filter((n) => !doneById.get(n.id)?.done).length;
  const consolidatedCount = visible.nodes.filter(isTreeNodeConsolidatedSummary).length;
  const selected = branchRootId
    ? [findBranch(topo.roots, branchRootId)].filter((b) => b !== null)
    : topo.roots;

  const nodes: Array<{
    readonly id: TreeNodeId;
    readonly parentId: TreeNodeId | null;
    readonly extraParentIds: ReadonlyArray<TreeNodeId>;
    readonly depth: number;
    readonly siblingIndex: number;
    readonly siblingCount: number;
    readonly role: TreeChatNode["role"];
    readonly title: string;
    readonly done: boolean;
    readonly doneOverride: TreeChatNode["doneOverride"];
    readonly reactions: ReadonlyArray<string>;
    readonly consolidatedCount: number;
    readonly focused: boolean;
    readonly inViewport: boolean;
  }> = [];
  const outlineLines: Array<string> = [];
  const walk = (
    bs: ReadonlyArray<OrderedTreeChatBranch>,
    parentId: TreeNodeId | null,
    depth: number,
  ) => {
    const indent = "  ".repeat(depth);
    bs.forEach((b, i) => {
      const n = b.node;
      const item = {
        id: n.id,
        parentId,
        extraParentIds: b.extraParentIds,
        depth,
        siblingIndex: i,
        siblingCount: bs.length,
        role: n.role,
        title: extractTitle(formatTreeChatNodeText(n)),
        done: doneById.get(n.id)?.done ?? false,
        doneOverride: n.doneOverride,
        reactions: fmtRx(n),
        consolidatedCount: getTreeNodeConsolidatedFromIds(n).length,
        focused: vp?.focusedNodeId === n.id,
        inViewport: vpSet.has(n.id),
      };
      nodes.push(item);
      const flags = [
        item.role,
        item.done ? "done" : "undone",
        ...(item.consolidatedCount > 0 ? [`consolidated:${item.consolidatedCount}`] : []),
        ...(item.reactions.length > 0 ? [item.reactions.join(" ")] : []),
        ...(item.extraParentIds.length > 0 ? [`also-from:${item.extraParentIds.join(",")}`] : []),
        ...(item.focused ? ["FOCUSED"] : item.inViewport ? ["IN_VIEW"] : []),
      ];
      outlineLines.push(
        `${indent}- ${bs.length > 1 ? `[${i + 1}/${bs.length}] ` : ""}\`${item.id}\` (${flags.join(" | ")}) ${item.title}`,
      );
      if (b.children.length > 0) walk(b.children, n.id, depth + 1);
    });
  };
  if (!viewportOnly) walk(selected, null, 0);

  const lines = [
    "# Tree Chat Spatial Outline (strict left-to-right order)",
    `Visible cards: ${visible.nodes.length} (${undoneCount} undone, ${consolidatedCount} consolidated) | Total stored cards: ${snapshot.nodes.length}`,
    vp
      ? `Current viewport (${vp.viewMode}): focused=${vp.focusedNodeId ?? "none"} | visible=[${vp.visibleNodeIds.join(", ")}]`
      : "Current viewport: unavailable",
  ];
  if (viewportOnly) {
    const byId = new Map(visible.nodes.map((n) => [n.id, n] as const));
    const ids = [
      ...new Set([...(vp?.focusedNodeId ? [vp.focusedNodeId] : []), ...(vp?.visibleNodeIds ?? [])]),
    ];
    if (ids.length > 0) {
      lines.push("", "## Cards in Current Viewport");
      for (const id of ids) {
        const n = byId.get(id);
        if (n)
          lines.push(
            `- \`${id}\` (${n.role} | ${doneById.get(id)?.done ? "done" : "undone"}${vp?.focusedNodeId === id ? " | FOCUSED" : ""}) ${extractTitle(formatTreeChatNodeText(n))}`,
          );
      }
    }
  } else if (outlineLines.length > 0) {
    lines.push(
      "",
      "Siblings at every level are listed strictly left to right as shown on screen.",
      "",
      ...outlineLines,
    );
  } else {
    lines.push("", "(No matching visible cards.)");
  }
  return {
    threadId: snapshot.threadId,
    latestSeq: snapshot.latestSeq,
    visibleCardCount: visible.nodes.length,
    totalCardCount: snapshot.nodes.length,
    undoneCount,
    consolidatedCount,
    viewport: vp,
    nodes,
    outlineMarkdown: lines.join("\n"),
  };
}

function renderBranches(
  bs: ReadonlyArray<OrderedTreeChatBranch>,
  doneById: ReadonlyMap<TreeNodeId, TreeChatNodeDoneState>,
  prefix: ReadonlyArray<number>,
  opts: {
    readonly mode: "visible" | "raw";
    readonly appendixFileName: string;
    readonly into?: ReadonlyMap<TreeNodeId, TreeNodeId>;
    readonly replied?: ReadonlyMap<TreeNodeId, ReadonlyArray<TreeNodeId>>;
  },
  out: Array<string>,
) {
  bs.forEach((b, i) => {
    const n = b.node;
    const p = [...prefix, i + 1];
    const fromIds = getTreeNodeConsolidatedFromIds(n);
    const into = opts.mode === "raw" ? opts.into?.get(n.id) : undefined;
    const rep = opts.mode === "raw" ? opts.replied?.get(n.id) : undefined;
    const qIds = (ids: ReadonlyArray<TreeNodeId>) => ids.map((id) => `\`${id}\``).join(", ");
    const meta = [
      `id: \`${n.id}\``,
      `role: ${n.role}`,
      `seq: ${n.seq}`,
      `status: ${doneById.get(n.id)?.done ? "done" : "undone"}${n.doneOverride ? ` (${n.doneOverride} override)` : ""}`,
      `createdAt: ${n.createdAt}`,
      n.parents.length > 0 ? `parents: ${qIds(n.parents)}` : "parents: (root)",
      ...(b.extraParentIds.length > 0 ? [`mergeParents: ${qIds(b.extraParentIds)}`] : []),
      ...(n.reactions.length > 0 ? [`reactions: ${fmtRx(n).join(", ")}`] : []),
      ...(n.voice !== undefined ? [`voice: ${n.voice.status}`] : []),
      ...(opts.mode === "visible" && fromIds.length > 0
        ? [
            `consolidatedFrom: ${fromIds.length} cards (${qIds(fromIds)}; see \`${opts.appendixFileName}\`)`,
          ]
        : []),
      ...(into ? [`consolidatedInto: \`${into}\``] : []),
      ...(rep && rep.length > 0 ? [`repliedUnderConsolidated: ${qIds(rep)}`] : []),
    ];
    const displayText = formatTreeChatNodeText(n);
    out.push(
      `${"#".repeat(Math.min(6, prefix.length + 2))} ${p.join(".")} ${n.role === "user" ? "User" : "Assistant"}: ${extractTitle(displayText)}`,
      "",
      `*${meta.join(" · ")}*`,
      "",
    );
    if (n.quote?.trim())
      out.push(
        n.quote
          .trim()
          .split(/\r?\n/)
          .map((l) => `> ${l}`)
          .join("\n"),
        "",
      );
    out.push(displayText, "");
    if (b.children.length > 0) renderBranches(b.children, doneById, p, opts, out);
  });
}

export function renderTreeChatExportMarkdown(input: {
  readonly threadId: TreeChatSnapshot["threadId"];
  readonly threadTitle?: string | null | undefined;
  readonly exportedAt: string;
  readonly snapshot: TreeChatSnapshot;
  readonly visibleFileName: string;
  readonly appendixFileName: string;
}) {
  const { threadId, threadTitle, exportedAt, snapshot, visibleFileName, appendixFileName } = input;
  const vis = projectVisibleTreeChatNodes(snapshot.nodes);
  const visDone = computeTreeChatDoneStateMap(vis.nodes);
  const visTopo = buildOrderedTreeChatTopology(vis.nodes, vis.orderSeqById);
  const raw = projectRawOriginalTreeChatNodes(snapshot.nodes);
  const rawDone = computeTreeChatDoneStateMap(raw.nodes);
  const rawTopo = buildOrderedTreeChatTopology(raw.nodes, raw.orderSeqById);
  const visUndone = vis.nodes.filter((n) => !visDone.get(n.id)?.done).length;
  const consolidatedCount = vis.nodes.filter(isTreeNodeConsolidatedSummary).length;
  const suffix = threadTitle?.trim() ? `: ${threadTitle.trim()}` : "";
  const hdr = (label: string, s: string, link: string) => [
    `# Design Tree Export (${label})${suffix}`,
    "",
    `- Thread ID: \`${threadId}\``,
    `- Exported At: ${exportedAt}`,
    `- Latest Seq: ${snapshot.latestSeq}`,
    s,
    link,
    "",
  ];
  const visibleLines = hdr(
    "Visible View",
    `- Visible Cards: ${vis.nodes.length} (${visUndone} undone, ${consolidatedCount} consolidated)`,
    `- Full Original Transcript (Source of Truth): \`${appendixFileName}\``,
  );
  if (visTopo.roots.length === 0) visibleLines.push("*(Empty tree.)*", "");
  else
    renderBranches(visTopo.roots, visDone, [], { mode: "visible", appendixFileName }, visibleLines);

  const appendixLines = hdr(
    "Raw Original Appendix",
    `- Original Cards: ${raw.nodes.length} (${consolidatedCount} consolidated subtrees currently collapsed in visible view)`,
    `- Visible View File: \`${visibleFileName}\``,
  );
  if (rawTopo.roots.length === 0) appendixLines.push("*(Empty tree.)*", "");
  else
    renderBranches(
      rawTopo.roots,
      rawDone,
      [],
      {
        mode: "raw",
        appendixFileName,
        into: raw.consolidatedIntoById,
        replied: raw.repliedToConsolidationIdsById,
      },
      appendixLines,
    );

  return {
    visibleMarkdown: visibleLines.join("\n"),
    appendixMarkdown: appendixLines.join("\n"),
    visibleCardCount: vis.nodes.length,
    rawCardCount: raw.nodes.length,
    consolidatedCount,
  };
}
