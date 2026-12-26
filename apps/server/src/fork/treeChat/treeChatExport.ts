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
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  TreeChatError,
  type TreeChatNode,
  type TreeChatReportViewportInput,
  type TreeChatSnapshot,
  type TreeChatViewportState,
  type TreeNodeId,
} from "@t3tools/contracts/fork/treeChat";
import { formatTreeChatNodeText } from "@t3tools/shared/fork/voiceTranscription";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";

const TITLE_MAX = 96;
const MAX_TRACKED_VIEWPORT_THREADS = 256;
const MAX_REPORTED_VISIBLE_NODES = 512;

export type TreeChatOutlineResult = ReturnType<typeof buildTreeChatOutline>;

const sanitizeExportFilePrefix = (raw: string): string =>
  raw
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 96) || "design-tree";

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

function buildTreeChatOutline(input: {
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

  const outlineItem = (
    b: OrderedTreeChatBranch,
    parentId: TreeNodeId | null,
    depth: number,
    siblingIndex: number,
    siblingCount: number,
  ) => {
    const n = b.node;
    return {
      id: n.id,
      parentId,
      extraParentIds: b.extraParentIds,
      depth,
      siblingIndex,
      siblingCount,
      role: n.role,
      title: extractTitle(formatTreeChatNodeText(n)),
      done: doneById.get(n.id)?.done ?? false,
      doneOverride: n.doneOverride,
      reactions: fmtRx(n),
      consolidatedCount: getTreeNodeConsolidatedFromIds(n).length,
      focused: vp?.focusedNodeId === n.id,
      inViewport: vpSet.has(n.id),
    };
  };
  const nodes: Array<ReturnType<typeof outlineItem>> = [];
  const outlineLines: Array<string> = [];
  const walk = (
    bs: ReadonlyArray<OrderedTreeChatBranch>,
    parentId: TreeNodeId | null,
    depth: number,
  ) => {
    const indent = "  ".repeat(depth);
    bs.forEach((b, i) => {
      const item = outlineItem(b, parentId, depth, i, bs.length);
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
      if (b.children.length > 0) walk(b.children, b.node.id, depth + 1);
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

type RenderBranchOptions =
  | { readonly mode: "visible"; readonly appendixFileName: string }
  | {
      readonly mode: "raw";
      readonly into: ReadonlyMap<TreeNodeId, TreeNodeId>;
      readonly replied: ReadonlyMap<TreeNodeId, ReadonlyArray<TreeNodeId>>;
    };

function renderBranches(
  bs: ReadonlyArray<OrderedTreeChatBranch>,
  doneById: ReadonlyMap<TreeNodeId, TreeChatNodeDoneState>,
  prefix: ReadonlyArray<number>,
  opts: RenderBranchOptions,
  out: Array<string>,
) {
  bs.forEach((b, i) => {
    const n = b.node;
    const p = [...prefix, i + 1];
    const fromIds = getTreeNodeConsolidatedFromIds(n);
    const into = opts.mode === "raw" ? opts.into.get(n.id) : undefined;
    const rep = opts.mode === "raw" ? opts.replied.get(n.id) : undefined;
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

function renderTreeChatExportMarkdown(input: {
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

const realLocation = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
): Effect.Effect<string> =>
  fileSystem.realPath(target).pipe(
    Effect.catch(() => {
      const parent = path.dirname(target);
      return parent === target
        ? Effect.succeed(target)
        : Effect.map(realLocation(fileSystem, path, parent), (real) =>
            path.join(real, path.basename(target)),
          );
    }),
  );

function isPathWithinRoot(path: Path.Path, root: string, candidate: string): boolean {
  if (path.dirname(root) === root) return false;
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
  );
}

const exportError = (code: "invalid_request" | "not_found" | "internal", message: string) =>
  new TreeChatError({ code, message });

const assertSafeFile = (fs: FileSystem.FileSystem, filePath: string) =>
  fs.lstat(filePath).pipe(
    Effect.orElseSucceed(() => null),
    Effect.flatMap((stat) =>
      stat !== null && stat.type !== "File"
        ? Effect.fail(
            exportError(
              "invalid_request",
              "Export target path must not be a symlink or directory.",
            ),
          )
        : Effect.void,
    ),
  );

const checkAllowed = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  targetDir: string,
  allowed: ReadonlyArray<string>,
) =>
  allowed.length === 0
    ? Effect.void
    : realLocation(fs, path, targetDir).pipe(
        Effect.flatMap((realTarget) =>
          allowed.some((root) => isPathWithinRoot(path, root, realTarget))
            ? Effect.void
            : Effect.fail(
                exportError(
                  "invalid_request",
                  "outputDir must be within the thread workspace or the server Tree Chat export directory.",
                ),
              ),
        ),
      );

export const makeTreeChatOutlineAndExport = Effect.fn("treeChatExport.makeOutlineAndExport")(
  function* (deps: {
    readonly assertEnabled: Effect.Effect<void, TreeChatError>;
    readonly getTree: (threadId: ThreadId) => Effect.Effect<TreeChatSnapshot, TreeChatError>;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const projectStore = Option.getOrUndefined(
      yield* Effect.serviceOption(ProjectStore.ProjectStoreV2),
    );
    const defaultDir = path.join(serverConfig.baseDir, "exports", "tree-chat");
    const viewports = new Map<ThreadId, TreeChatViewportState>();

    const reportViewport = Effect.fn("TreeChatService.reportViewport")(function* (
      input: TreeChatReportViewportInput,
    ) {
      yield* deps.assertEnabled;
      viewports.delete(input.threadId);
      viewports.set(input.threadId, {
        focusedNodeId: input.focusedNodeId,
        visibleNodeIds: [...new Set(input.visibleNodeIds)].slice(0, MAX_REPORTED_VISIBLE_NODES),
        viewMode: input.viewMode,
        updatedAt: DateTime.formatIso(yield* DateTime.now),
      });
      for (const oldest of viewports.keys()) {
        if (viewports.size <= MAX_TRACKED_VIEWPORT_THREADS) break;
        viewports.delete(oldest);
      }
      return { ok: true as const };
    });

    const getOutline = Effect.fn("TreeChatService.getOutline")(function* (input: {
      readonly threadId: ThreadId;
      readonly branchRootId?: TreeNodeId | undefined;
      readonly viewportOnly?: boolean | undefined;
    }) {
      if (input.viewportOnly && input.branchRootId !== undefined) {
        return yield* exportError(
          "invalid_request",
          "Cannot combine viewportOnly with branchRootId.",
        );
      }
      const outline = buildTreeChatOutline({
        snapshot: yield* deps.getTree(input.threadId),
        viewport: viewports.get(input.threadId) ?? null,
        branchRootId: input.branchRootId,
        viewportOnly: input.viewportOnly,
      });
      if (input.branchRootId && outline.nodes.length === 0) {
        return yield* exportError(
          "not_found",
          `Visible Tree Chat card ${input.branchRootId} was not found.`,
        );
      }
      return outline;
    });

    const exportMarkdown = Effect.fn("TreeChatService.exportMarkdown")(function* (input: {
      readonly threadId: ThreadId;
      readonly outputDir?: string | undefined;
      readonly filePrefix?: string | undefined;
    }) {
      const [snapshot, shell, now] = yield* Effect.all([
        deps.getTree(input.threadId),
        threadManagement.getThreadShell(input.threadId).pipe(Effect.orElseSucceed(() => null)),
        DateTime.now,
      ]);
      const trimmedDir = input.outputDir?.trim() ?? "";
      if (trimmedDir.includes("\0") || (trimmedDir !== "" && !path.isAbsolute(trimmedDir))) {
        return yield* exportError(
          "invalid_request",
          "outputDir must be a valid absolute directory path.",
        );
      }
      const targetDir = path.resolve(trimmedDir || defaultDir);
      if (path.dirname(targetDir) === targetDir) {
        return yield* exportError("invalid_request", "outputDir cannot be a filesystem root.");
      }
      const project =
        shell === null || projectStore === undefined
          ? null
          : Option.getOrNull(
              yield* projectStore
                .get(shell.projectId)
                .pipe(Effect.orElseSucceed(() => Option.none())),
            );
      const allowed = trimmedDir
        ? yield* Effect.forEach(
            [
              ...new Set(
                [defaultDir, shell?.worktreePath, project?.workspaceRoot]
                  .filter((r): r is string => Boolean(r))
                  .map((r) => path.resolve(r)),
              ),
            ],
            (root) => realLocation(fs, path, root),
          )
        : [];
      yield* checkAllowed(fs, path, targetDir, allowed);
      const prefix = sanitizeExportFilePrefix(
        input.filePrefix ?? `design-tree-${snapshot.threadId}`,
      );
      const visibleFileName = `${prefix}.md`;
      const appendixFileName = `${prefix}.appendix.md`;
      const visiblePath = path.join(targetDir, visibleFileName);
      const appendixPath = path.join(targetDir, appendixFileName);
      const rendered = renderTreeChatExportMarkdown({
        threadId: snapshot.threadId,
        threadTitle: shell?.title,
        exportedAt: DateTime.formatIso(now),
        snapshot,
        visibleFileName,
        appendixFileName,
      });
      yield* fs
        .makeDirectory(targetDir, { recursive: true })
        .pipe(
          Effect.mapError((e) =>
            exportError("internal", `Failed to create export directory: ${String(e)}`),
          ),
        );
      yield* checkAllowed(fs, path, targetDir, allowed);
      yield* assertSafeFile(fs, visiblePath);
      yield* assertSafeFile(fs, appendixPath);
      yield* Effect.all([
        fs.writeFileString(visiblePath, rendered.visibleMarkdown),
        fs.writeFileString(appendixPath, rendered.appendixMarkdown),
      ]).pipe(
        Effect.mapError((e) =>
          exportError("internal", `Failed to write export files: ${String(e)}`),
        ),
      );
      return {
        ...rendered,
        visiblePath,
        appendixPath,
        visibleBytes: Buffer.byteLength(rendered.visibleMarkdown, "utf8"),
        appendixBytes: Buffer.byteLength(rendered.appendixMarkdown, "utf8"),
      };
    });

    return { reportViewport, getOutline, exportMarkdown };
  },
);

export type TreeChatExportResult = Effect.Success<
  ReturnType<Effect.Success<ReturnType<typeof makeTreeChatOutlineAndExport>>["exportMarkdown"]>
>;
