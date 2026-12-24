import type { TreeChatNode, TreeNodeId } from "@t3tools/contracts/fork/treeChat";
import { formatTreeChatNodeText } from "@t3tools/shared/fork/voiceTranscription";

import { getTreeChatNodeDoneState, type TreeChatNodeDoneState } from "./treeChatDone";
import { summarizeRichFenceForPreview } from "./treeChatRichBlocks";
import type { TreeChatCameraState } from "./treeChatViewStore";
import type { TreeLayoutEdge, TreeLayoutNode, TreeLayoutResult } from "./treeLayout";

export const TREE_CHAT_READ_ZOOM = 0.42;
export const TREE_CHAT_SKELETON_END_ZOOM = 0.13;
const TREE_CHAT_OVERVIEW_ZOOM = 0.14;

export interface TreeChatZoomPalette {
  readonly card: string;
  readonly message: string;
  readonly border: string;
  readonly edge: string;
  readonly text: string;
  readonly muted: string;
  readonly live: string;
  readonly closed: string;
}

const greekBarsCache = new WeakMap<TreeChatNode, ReadonlyArray<number>>();
const edgePathCache = new WeakMap<TreeLayoutEdge, Path2D>();

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function mix(from: number, to: number, t: number): number {
  return from + (to - from) * t;
}

export function computeSkeletonMix(zoom: number): number {
  const tRaw = clamp(
    (zoom - TREE_CHAT_SKELETON_END_ZOOM) / (TREE_CHAT_READ_ZOOM - TREE_CHAT_SKELETON_END_ZOOM),
    0,
    1,
  );
  return tRaw * tRaw * (3 - 2 * tRaw);
}

function stripMarkdownForPreview(text: string): string {
  return text
    .replace(/```([^\n`]*)\n([\s\S]*?)```/g, (_match, info: string, body: string) => {
      const lang = info.trim().split(/\s+/)[0] ?? "";
      return ` ${summarizeRichFenceForPreview(lang, body)} `;
    })
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractNodePreview(node: TreeChatNode): {
  readonly title: string;
  readonly excerpt: string;
} {
  const source = formatTreeChatNodeText(node, "display");
  const firstLine = source
    .split(/\n+/)
    .map((line) => stripMarkdownForPreview(line))
    .find((line) => line.length > 0);
  const full = stripMarkdownForPreview(source);
  const title = (firstLine ?? full).slice(0, 72);
  const rest = full.startsWith(title) ? full.slice(title.length).trim() : full;
  const excerpt = rest.length > 0 ? rest.slice(0, 140) : "";
  return { title, excerpt };
}

function getGreekBars(node: TreeChatNode): ReadonlyArray<number> {
  const cached = greekBarsCache.get(node);
  if (cached !== undefined) return cached;
  const plain = stripMarkdownForPreview(node.text);
  const lineCount = node.text
    .split(/\n+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0).length;
  const targetCount = Math.min(
    7,
    Math.max(2, Math.round(plain.length / 42) + (lineCount > 2 ? 1 : 0)),
  );
  let seed = (node.seq || 1) * 2654435761;
  const nextFrac = (lo: number, hi: number): number => {
    seed = Math.imul(seed ^ (seed >>> 13), 1274126177);
    seed = seed ^ (seed >>> 16);
    const u = (seed >>> 0) / 4294967295;
    return lo + u * (hi - lo);
  };
  const bars: Array<number> = [];
  for (let index = 0; index < targetCount; index += 1) {
    if (index === 0) {
      bars.push(nextFrac(0.46, 0.72));
    } else if (index === targetCount - 1) {
      bars.push(nextFrac(0.34, 0.64));
    } else {
      bars.push(nextFrac(0.68, 0.95));
    }
  }
  greekBarsCache.set(node, bars);
  return bars;
}

function getEdgePath2D(edge: TreeLayoutEdge): Path2D | null {
  if (typeof Path2D === "undefined") return null;
  const cached = edgePathCache.get(edge);
  if (cached !== undefined) return cached;
  const path = new Path2D(edge.path);
  edgePathCache.set(edge, path);
  return path;
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  ctx.beginPath();
  if (typeof ctx.roundRect === "function") {
    ctx.roundRect(x, y, width, height, r);
    return;
  }
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function isDarkThemeRoot(el: HTMLElement): boolean {
  const root = el.ownerDocument.documentElement;
  if (root.classList.contains("dark")) return true;
  if (root.classList.contains("light")) return false;
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  );
}

export function readTreeChatZoomPalette(
  el: HTMLElement,
  resolvedTheme?: string,
): TreeChatZoomPalette {
  const dark = resolvedTheme ? resolvedTheme === "dark" : isDarkThemeRoot(el);
  const css = getComputedStyle(el);
  const readVar = (name: string, fallback: string): string => {
    const value = css.getPropertyValue(name).trim();
    return value.length > 0 ? value : fallback;
  };
  return {
    card: readVar("--card", dark ? "#181b1f" : "#ffffff"),
    message: readVar("--message-surface", dark ? "#1e2630" : "#eff4fb"),
    border: readVar("--contrast-border", dark ? "#2b3139" : "#dde3ea"),
    edge: dark ? "#566371" : "#96a4b3",
    text: readVar("--foreground", dark ? "#eceff2" : "#182026"),
    muted: readVar("--contrast-muted-foreground", dark ? "#98a3b0" : "#5a6673"),
    live: dark ? "#34d399" : "#0f9d7a",
    closed: dark ? "#434e5a" : "#b8c3ce",
  };
}

export function hitTestTreeLayoutNode(
  layout: TreeLayoutResult,
  camera: TreeChatCameraState,
  localX: number,
  localY: number,
): TreeLayoutNode | null {
  if (camera.zoom <= 0) return null;
  const worldX = (localX - camera.x) / camera.zoom;
  const worldY = (localY - camera.y) / camera.zoom;
  // Slightly pad tiny overview blocks in screen space so narrow blocks remain easy to target.
  const hitPadWorld = camera.zoom < TREE_CHAT_OVERVIEW_ZOOM ? 3 / camera.zoom : 0;
  for (let index = layout.nodes.length - 1; index >= 0; index -= 1) {
    const placed = layout.nodes[index]!;
    if (
      worldX >= placed.x - hitPadWorld &&
      worldX <= placed.x + placed.width + hitPadWorld &&
      worldY >= placed.y - hitPadWorld &&
      worldY <= placed.y + placed.height + hitPadWorld
    ) {
      return placed;
    }
  }
  return null;
}

export function drawTreeChatZoomCanvas(input: {
  readonly canvas: HTMLCanvasElement;
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
  readonly layout: TreeLayoutResult;
  readonly camera: TreeChatCameraState;
  readonly doneById: ReadonlyMap<TreeNodeId, TreeChatNodeDoneState>;
  readonly hoveredNodeId: TreeNodeId | null;
  readonly hideResolved: boolean;
  readonly pinnedUnreadIds: ReadonlySet<TreeNodeId>;
  readonly palette: TreeChatZoomPalette;
}): void {
  const {
    canvas,
    width,
    height,
    dpr,
    layout,
    camera,
    doneById,
    hoveredNodeId,
    hideResolved,
    pinnedUnreadIds,
    palette,
  } = input;
  if (width <= 0 || height <= 0) return;

  const targetPixelW = Math.max(1, Math.round(width * dpr));
  const targetPixelH = Math.max(1, Math.round(height * dpr));
  if (canvas.width !== targetPixelW || canvas.height !== targetPixelH) {
    canvas.width = targetPixelW;
    canvas.height = targetPixelH;
  }

  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const z = camera.zoom;
  const isOverview = z < TREE_CHAT_OVERVIEW_ZOOM;
  const skeletonMix = computeSkeletonMix(z);
  const cardRadius = mix(2.5, 8, skeletonMix);
  const margin = 24;

  const isNodeDimmed = (nodeId: TreeNodeId): boolean =>
    hideResolved && !pinnedUnreadIds.has(nodeId) && getTreeChatNodeDoneState(doneById, nodeId).done;

  // Draw edges in exact world coordinates so multi-parent DAG routes match the SVG stage.
  ctx.save();
  ctx.translate(camera.x, camera.y);
  ctx.scale(z, z);
  ctx.strokeStyle = palette.edge;
  ctx.lineWidth = Math.max(1, Math.min(1.6, z * 1.45)) / Math.max(0.001, z);
  for (const edge of layout.edges) {
    const sx1 = camera.x + edge.x1 * z;
    const sy1 = camera.y + edge.y1 * z;
    const sx2 = camera.x + edge.x2 * z;
    const sy2 = camera.y + edge.y2 * z;
    if (
      Math.max(sx1, sx2) < -40 ||
      Math.min(sx1, sx2) > width + 40 ||
      Math.max(sy1, sy2) < -40 ||
      Math.min(sy1, sy2) > height + 40
    ) {
      continue;
    }
    const dimmed = isNodeDimmed(edge.toId);
    ctx.globalAlpha = dimmed ? 0.2 : isOverview ? 0.55 : 0.7;
    const path2d = getEdgePath2D(edge);
    if (path2d !== null) {
      ctx.stroke(path2d);
    } else {
      ctx.beginPath();
      ctx.moveTo(edge.x1, edge.y1);
      ctx.lineTo(edge.x2, edge.y2);
      ctx.stroke();
    }
  }
  ctx.restore();
  ctx.globalAlpha = 1;

  // Draw cards: continuous morph from flat rounded skeleton bars (~42%) to pure status blocks (<=13%).
  // Never dim or flicker non-hovered blocks on mouseover.
  for (const placed of layout.nodes) {
    const left = camera.x + placed.x * z;
    const top = camera.y + placed.y * z;
    const screenW = Math.max(2, placed.width * z);
    const screenH = Math.max(isOverview ? 3 : 6, placed.height * z);

    if (
      left + screenW < -margin ||
      left > width + margin ||
      top + screenH < -margin ||
      top > height + margin
    ) {
      continue;
    }

    const doneState = getTreeChatNodeDoneState(doneById, placed.node.id);
    const done = doneState.done;
    const isHovered = hoveredNodeId === placed.node.id;
    const baseAlpha = isNodeDimmed(placed.node.id) ? 0.28 : 1;
    const radius = Math.min(cardRadius, screenH / 3);

    // 1. Base status color block (solid emerald for undone, quiet slate for done).
    ctx.globalAlpha = baseAlpha;
    ctx.fillStyle = done ? palette.closed : palette.live;
    drawRoundedRectPath(ctx, left, top, screenW, screenH, radius);
    ctx.fill();

    // 2. Smooth card surface crossfade as zoom approaches readable threshold.
    if (skeletonMix > 0.02) {
      ctx.globalAlpha = baseAlpha * skeletonMix * (done ? 0.96 : 0.84);
      ctx.fillStyle = placed.node.role === "user" ? palette.message : palette.card;
      drawRoundedRectPath(ctx, left, top, screenW, screenH, radius);
      ctx.fill();
    }

    // 3. Quiet border as skeleton emerges, plus crisp single-block outline on hover.
    if (skeletonMix > 0.06 || isHovered) {
      ctx.globalAlpha = isHovered ? 1 : baseAlpha * skeletonMix;
      ctx.lineWidth = isHovered ? 1.8 : 1;
      ctx.strokeStyle = isHovered ? palette.text : done ? palette.border : palette.live;
      drawRoundedRectPath(ctx, left, top, screenW, screenH, radius);
      ctx.stroke();
    }

    // 4. Flat rounded horizontal text bars that fade smoothly out into pure blocks.
    if (skeletonMix > 0.05 && screenW >= 42 && screenH >= 18) {
      const padX = Math.max(5, 13 * z);
      const padY = Math.max(5, 12 * z);
      const availW = screenW - padX * 2;
      const availH = screenH - padY * 2;
      const barH = clamp(5.5 * z + 1.8, 2.2, 5.2);
      const rowGap = clamp(12.5 * z + 2.2, 4.2, 9.6);
      const avatarR = clamp(8.5 * z + 1.5, 3, 6.2);

      const avCx = left + padX + avatarR;
      const avCy = top + padY + avatarR;
      ctx.globalAlpha = baseAlpha * skeletonMix * 0.34;
      ctx.fillStyle = done ? palette.muted : palette.live;
      ctx.beginPath();
      ctx.arc(avCx, avCy, avatarR, 0, Math.PI * 2);
      ctx.fill();

      if (!done) {
        ctx.globalAlpha = baseAlpha * skeletonMix * 0.95;
        ctx.fillStyle = palette.live;
        ctx.beginPath();
        ctx.arc(
          avCx + avatarR * 0.72,
          avCy - avatarR * 0.72,
          Math.max(1.8, avatarR * 0.38),
          0,
          Math.PI * 2,
        );
        ctx.fill();
      }

      const bars = getGreekBars(placed.node);
      const maxRows = Math.min(bars.length, Math.max(1, Math.floor(availH / rowGap)));
      const firstRowOffset = avatarR * 2 + Math.max(4, 7 * z);
      for (let index = 0; index < maxRows; index += 1) {
        const isFirst = index === 0;
        const bx = isFirst ? left + padX + firstRowOffset : left + padX;
        const maxLineW = isFirst ? Math.max(10, availW - firstRowOffset) : availW;
        const bw = Math.max(8, maxLineW * bars[index]!);
        const by = isFirst ? avCy - barH / 2 : top + padY + firstRowOffset + (index - 1) * rowGap;
        if (by + barH > top + screenH - padY + 1) break;
        ctx.globalAlpha = baseAlpha * skeletonMix * (isFirst ? 0.38 : 0.22);
        ctx.fillStyle = done ? palette.muted : palette.text;
        drawRoundedRectPath(ctx, bx, by, bw, barH, barH / 2);
        ctx.fill();
      }
    }
  }

  ctx.globalAlpha = 1;
}
