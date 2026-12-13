import type { TreeNodeId } from "@t3tools/contracts";
import { useEffect, useLayoutEffect, useRef } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import type { TreeCardComposerMode } from "./TreeChatCard";
import type { TreeChatCameraState } from "./treeChatViewStore";
import type { TreeLayoutResult } from "./treeLayout";

const OFFSCREEN_CULL_MIN_CARDS = 16;
const OFFSCREEN_CULL_OVERSCAN = 1.5;
const OFFSCREEN_CULL_LIVE_OVERSCAN = 0.25;
const OFFSCREEN_CULL_APPROACH_MARGIN = 0.1;
const OFFSCREEN_CULL_LIVE_UNHIDE_BUDGET = 8;
const OFFSCREEN_CULL_IDLE_DELAY_MS = 220;

interface WorldBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

interface OffscreenCullContext {
  readonly visible: boolean;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly layout: TreeLayoutResult | null;
  readonly heightsById: Readonly<Record<string, number>>;
  readonly focusedNodeId: TreeNodeId | null;
  readonly composerByNodeId: Readonly<Record<string, TreeCardComposerMode>>;
}

function computeCullBounds(
  camera: TreeChatCameraState,
  viewportWidth: number,
  viewportHeight: number,
  overscan: number,
): WorldBounds {
  const visMinX = -camera.x / camera.zoom;
  const visMaxX = (viewportWidth - camera.x) / camera.zoom;
  const visMinY = -camera.y / camera.zoom;
  const visMaxY = (viewportHeight - camera.y) / camera.zoom;
  const padX = (viewportWidth * overscan) / camera.zoom;
  const padY = (viewportHeight * overscan) / camera.zoom;
  return {
    minX: visMinX - padX,
    maxX: visMaxX + padX,
    minY: visMinY - padY,
    maxY: visMaxY + padY,
  };
}

function animateLayout(
  stage: HTMLDivElement,
  previous: TreeLayoutResult,
  layout: TreeLayoutResult,
  bounds: WorldBounds,
) {
  const timing = { duration: 190, easing: "cubic-bezier(0.22, 1, 0.36, 1)" };
  const visible = new Set<TreeNodeId>();
  for (const child of stage.children) {
    if (!(child instanceof HTMLElement) || child.hidden || child.dataset.entering === "true") {
      continue;
    }
    const id = child.dataset.nodeId as TreeNodeId;
    const from = previous.nodeById.get(id);
    const to = layout.nodeById.get(id);
    if (!from || !to) continue;
    if (
      Math.min(from.x, to.x) > bounds.maxX ||
      Math.max(from.x, to.x) + to.width < bounds.minX ||
      Math.min(from.y, to.y) > bounds.maxY ||
      Math.max(from.y + from.height, to.y + to.height) < bounds.minY
    ) {
      continue;
    }

    visible.add(id);
    const dx = from.x - to.x;
    const dy = from.y - to.y;
    if (dx !== 0 || dy !== 0) {
      child.animate({ translate: [`${dx}px ${dy}px`, "0px 0px"] }, { ...timing, composite: "add" });
    }
  }

  const paths = stage.querySelector(":scope > svg")?.children;
  if (!paths || !visible.size) return;
  const previousEdges = new Map(previous.edges.map((edge) => [edge.id, edge]));
  layout.edges.forEach((edge, index) => {
    if (!visible.has(edge.fromId) && !visible.has(edge.toId)) return;
    const from = previousEdges.get(edge.id);
    if (!from || from.path === edge.path) return;
    const dx = from.x1 - edge.x1;
    const dy = from.y1 - edge.y1;
    if (dx === from.x2 - edge.x2 && dy === from.y2 - edge.y2) {
      paths[index]?.animate(
        { translate: [`${dx}px ${dy}px`, "0px 0px"] },
        { ...timing, composite: "add" },
      );
    } else {
      paths[index]?.animate({ d: [`path("${from.path}")`, `path("${edge.path}")`] }, timing);
    }
  });
}

function isLiveViewportNearCullEdge(
  camera: TreeChatCameraState,
  viewportWidth: number,
  viewportHeight: number,
  safeBounds: WorldBounds,
): boolean {
  const visMinX = -camera.x / camera.zoom;
  const visMaxX = (viewportWidth - camera.x) / camera.zoom;
  const visMinY = -camera.y / camera.zoom;
  const visMaxY = (viewportHeight - camera.y) / camera.zoom;
  const marginX = (viewportWidth * OFFSCREEN_CULL_APPROACH_MARGIN) / camera.zoom;
  const marginY = (viewportHeight * OFFSCREEN_CULL_APPROACH_MARGIN) / camera.zoom;
  return (
    visMinX - marginX < safeBounds.minX ||
    visMaxX + marginX > safeBounds.maxX ||
    visMinY - marginY < safeBounds.minY ||
    visMaxY + marginY > safeBounds.maxY
  );
}

function unhideAllStageCards(stage: HTMLDivElement | null): void {
  if (!stage) return;
  const children = stage.children;
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index];
    if (
      child instanceof HTMLElement &&
      child.dataset.slot === "tree-chat-card" &&
      child.hasAttribute("hidden")
    ) {
      child.removeAttribute("hidden");
    }
  }
}

function reconcileStageOffscreenCulling(
  stage: HTMLDivElement | null,
  camera: TreeChatCameraState,
  ctx: OffscreenCullContext,
  findRevealedIds: ReadonlySet<TreeNodeId>,
  mode: "unhide-only" | "full",
  overscan: number = OFFSCREEN_CULL_OVERSCAN,
  unhideBudget: number = Number.POSITIVE_INFINITY,
): { readonly bounds: WorldBounds | null; readonly complete: boolean } {
  if (!stage) return { bounds: null, complete: true };
  const activeLayout = ctx.layout;
  if (
    !ctx.visible ||
    activeLayout === null ||
    ctx.viewportWidth <= 0 ||
    ctx.viewportHeight <= 0 ||
    activeLayout.nodes.length < OFFSCREEN_CULL_MIN_CARDS
  ) {
    unhideAllStageCards(stage);
    return { bounds: null, complete: true };
  }
  const bounds = computeCullBounds(camera, ctx.viewportWidth, ctx.viewportHeight, overscan);
  const children = stage.children;
  let unhiddenCount = 0;
  let complete = true;
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index];
    if (!(child instanceof HTMLElement) || child.dataset.slot !== "tree-chat-card") continue;
    const rawNodeId = child.dataset.nodeId;
    if (!rawNodeId) continue;
    const nodeId = rawNodeId as TreeNodeId;
    const placed = activeLayout.nodeById.get(nodeId);
    const mustShow =
      placed === undefined ||
      !Object.hasOwn(ctx.heightsById, nodeId) ||
      nodeId === ctx.focusedNodeId ||
      ctx.composerByNodeId[nodeId] !== undefined ||
      child.dataset.entering === "true" ||
      findRevealedIds.has(nodeId) ||
      (placed.x + placed.width >= bounds.minX &&
        placed.x <= bounds.maxX &&
        placed.y + placed.height >= bounds.minY &&
        placed.y <= bounds.maxY);
    if (mustShow) {
      if (child.hasAttribute("hidden")) {
        if (unhiddenCount >= unhideBudget) {
          complete = false;
          continue;
        }
        child.removeAttribute("hidden");
        unhiddenCount += 1;
      }
    } else if (mode === "full" && child.getAttribute("hidden") !== "until-found") {
      child.setAttribute("hidden", "until-found");
    }
  }
  return { bounds, complete };
}

function scheduleIdleTask(callback: () => void): () => void {
  let idleId: number | null = null;
  const timer = window.setTimeout(() => {
    if (typeof window.requestIdleCallback === "function") {
      idleId = window.requestIdleCallback(
        () => {
          idleId = null;
          callback();
        },
        { timeout: 250 },
      );
    } else {
      callback();
    }
  }, OFFSCREEN_CULL_IDLE_DELAY_MS);
  return () => {
    window.clearTimeout(timer);
    if (idleId !== null && typeof window.cancelIdleCallback === "function") {
      window.cancelIdleCallback(idleId);
    }
  };
}

export function useTreeChatOffscreenCulling(input: {
  readonly getStage: () => HTMLDivElement | null;
  readonly visible: boolean;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly layout: TreeLayoutResult;
  readonly cardWidth: number;
  readonly heightsById: Readonly<Record<string, number>>;
  readonly focusedNodeId: TreeNodeId | null;
  readonly composerByNodeId: Readonly<Record<string, TreeCardComposerMode>>;
  readonly camera: TreeChatCameraState;
  readonly getLiveCamera: () => TreeChatCameraState;
  readonly isGestureActive: () => boolean;
}) {
  const {
    getStage,
    visible,
    viewportWidth,
    viewportHeight,
    layout,
    cardWidth,
    heightsById,
    focusedNodeId,
    composerByNodeId,
    camera,
    getLiveCamera,
    isGestureActive,
  } = input;

  const safeBoundsRef = useRef<WorldBounds | null>(null);
  const findRevealedIdsRef = useRef<Set<TreeNodeId>>(new Set());
  const previousLayoutRef = useRef({ layout, focusedNodeId, cardWidth });
  const contextRef = useRef<OffscreenCullContext>({
    visible,
    viewportWidth,
    viewportHeight,
    layout,
    heightsById,
    focusedNodeId,
    composerByNodeId,
  });

  // Synchronize culling context and immediately unhide cards entering view or changing width before paint.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- unhides newly visible or resized cards synchronously before paint
  useLayoutEffect(() => {
    const nextCtx: OffscreenCullContext = {
      visible,
      viewportWidth,
      viewportHeight,
      layout,
      heightsById,
      focusedNodeId,
      composerByNodeId,
    };
    const previous = previousLayoutRef.current;
    if (layout !== previous.layout)
      previousLayoutRef.current = { layout, focusedNodeId, cardWidth };
    contextRef.current = nextCtx;
    if (previous.cardWidth !== cardWidth) {
      unhideAllStageCards(getStage());
      safeBoundsRef.current = null;
      return;
    }
    const gestureActive = isGestureActive();
    const activeCamera = gestureActive ? getLiveCamera() : camera;
    const stage = getStage();
    if (
      stage &&
      visible &&
      layout !== previous.layout &&
      (focusedNodeId !== null ||
        previous.focusedNodeId !== null ||
        layout.nodes.length !== previous.layout.nodes.length) &&
      previous.layout.nodes.length > 0 &&
      !gestureActive &&
      !window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      animateLayout(
        stage,
        previous.layout,
        layout,
        computeCullBounds(camera, viewportWidth, viewportHeight, 0.1),
      );
    }
    const result = reconcileStageOffscreenCulling(
      stage,
      activeCamera,
      nextCtx,
      findRevealedIdsRef.current,
      "unhide-only",
    );
    safeBoundsRef.current = result.bounds;
  }, [
    getStage,
    visible,
    viewportWidth,
    viewportHeight,
    layout,
    cardWidth,
    heightsById,
    focusedNodeId,
    composerByNodeId,
    camera,
    getLiveCamera,
    isGestureActive,
  ]);

  // Hide far-offscreen measured cards on idle using hidden="until-found" so browser Ctrl+F stays intact.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- schedules idle hidden="until-found" culling for far-offscreen measured cards
  useEffect(() => {
    if (
      !visible ||
      viewportWidth <= 0 ||
      viewportHeight <= 0 ||
      layout.nodes.length < OFFSCREEN_CULL_MIN_CARDS
    ) {
      return;
    }
    const ctx: OffscreenCullContext = {
      visible,
      viewportWidth,
      viewportHeight,
      layout,
      heightsById,
      focusedNodeId,
      composerByNodeId,
    };
    return scheduleIdleTask(() => {
      if (isGestureActive()) return;
      const result = reconcileStageOffscreenCulling(
        getStage(),
        camera,
        ctx,
        findRevealedIdsRef.current,
        "full",
      );
      safeBoundsRef.current = result.bounds;
    });
  }, [
    getStage,
    visible,
    viewportWidth,
    viewportHeight,
    layout,
    heightsById,
    focusedNodeId,
    composerByNodeId,
    camera,
    isGestureActive,
  ]);

  const onLiveCameraApplied = useStableCallback((liveCamera: TreeChatCameraState) => {
    const safeBounds = safeBoundsRef.current;
    const ctx = contextRef.current;
    if (
      safeBounds !== null &&
      ctx.viewportWidth > 0 &&
      ctx.viewportHeight > 0 &&
      isLiveViewportNearCullEdge(liveCamera, ctx.viewportWidth, ctx.viewportHeight, safeBounds)
    ) {
      const result = reconcileStageOffscreenCulling(
        getStage(),
        liveCamera,
        ctx,
        findRevealedIdsRef.current,
        "unhide-only",
        OFFSCREEN_CULL_LIVE_OVERSCAN,
        OFFSCREEN_CULL_LIVE_UNHIDE_BUDGET,
      );
      if (result.complete) {
        safeBoundsRef.current = result.bounds;
      }
    }
  });

  const onGestureStart = useStableCallback(() => {
    findRevealedIdsRef.current.clear();
  });

  const pinFindRevealedCard = useStableCallback((nodeId: TreeNodeId) => {
    findRevealedIdsRef.current.add(nodeId);
    const ctx = contextRef.current;
    const placed = ctx.layout?.nodeById.get(nodeId);
    if (!placed || ctx.viewportWidth <= 0 || ctx.viewportHeight <= 0) return null;
    return {
      placed,
      viewportWidth: ctx.viewportWidth,
      viewportHeight: ctx.viewportHeight,
    };
  });

  const resetForThreadSwitch = useStableCallback(() => {
    safeBoundsRef.current = null;
    findRevealedIdsRef.current.clear();
  });

  return {
    onLiveCameraApplied,
    onGestureStart,
    pinFindRevealedCard,
    resetForThreadSwitch,
  };
}
