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
  const prevCardWidthRef = useRef<number>(cardWidth);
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
    contextRef.current = nextCtx;
    if (prevCardWidthRef.current !== cardWidth) {
      prevCardWidthRef.current = cardWidth;
      unhideAllStageCards(getStage());
      safeBoundsRef.current = null;
      return;
    }
    const activeCamera = isGestureActive() ? getLiveCamera() : camera;
    const result = reconcileStageOffscreenCulling(
      getStage(),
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
