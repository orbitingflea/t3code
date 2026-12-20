import "./treeChat.css";

import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  collectExclusiveSubtreeIds,
  collectSubtreeReachableIds,
  getTreeNodeUpdatedSeq,
  isTreeNodeConsolidatedSummary,
  projectVisibleTreeChatNodes,
  type ScopedThreadRef,
  type TreeChatActionKind,
  type TreeChatDoneOverride,
  type TreeChatNode,
  type TreeChatReactionEmoji,
  type TreeChatVoiceAttachment,
  type TreeNodeId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import {
  Eye,
  EyeOff,
  LocateFixed,
  Plus,
  Scan,
  SendHorizontal,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { Button } from "../../components/ui/button";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useRenderedAppearance } from "../../hooks/useTheme";
import { observeResize } from "../../lib/observeResize";
import { cn, randomUUID } from "../../lib/utils";
import {
  brandProviderInstanceEntries,
  deriveProviderInstanceEntries,
} from "../../providerInstances";
import { useProject, useQuietThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import {
  isCoarsePointerDevice,
  isImeComposingKeyEvent,
  TREE_CHAT_COMPOSER_TEXTAREA_CLASS,
  type TreeCardComposerMode,
  type TreeChatAssistantAvatarInfo,
} from "./TreeChatCard";
import { TreeChatContextMenu, type TreeChatContextMenuTarget } from "./TreeChatContextMenu";
import {
  TreeChatImageLightbox,
  TreeChatRichInteractionContext,
  TreeChatRichTooltip,
  type TreeChatLightboxImage,
  type TreeChatRichTooltipHandle,
} from "./TreeChatImageLightbox";
import { TreeChatSelectionToolbar, clampTreeChatQuote } from "./TreeChatSelectionToolbar";
import { TreeChatStageContent } from "./TreeChatStage";
import { TreeChatVoiceComposerControl } from "./TreeChatVoiceComposerControl";
import {
  drawTreeChatZoomCanvas,
  extractNodePreview,
  hitTestTreeLayoutNode,
  readTreeChatZoomPalette,
  TREE_CHAT_READ_ZOOM,
} from "./TreeChatZoomCanvas";
import { useTreeChatPanelStatus } from "./treeChatCapability";
import {
  computeTargetManualDoneOverride,
  computeTreeChatDoneState,
  getTreeChatNodeDoneState,
  type TreeChatNodeDoneState,
} from "./treeChatDone";
import {
  deleteTreeChatUserNode,
  dispatchTreeChatAction,
  editTreeChatUserNode,
  expandTreeChatConsolidated,
  postTreeChatUserNode,
  reportTreeChatViewport,
  setTreeChatDoneOverride,
  setTreeChatReaction,
  useTreeChatSnapshot,
} from "./treeChatState";
import {
  getPinnedUnreadNodeIds,
  getUnseenAssistantNodeIds,
  hasOffscreenTreeNodes,
  isTreeCardVisibleInViewport,
  reconcileTreeChatSeenState,
  useTreeChatSeenState,
} from "./treeChatUnread";
import {
  readTreeChatViewState,
  type TreeChatCameraState,
  updateTreeChatViewCamera,
  updateTreeChatViewDraft,
  updateTreeChatViewRootDraft,
  writeTreeChatViewState,
} from "./treeChatViewStore";
import { computeTreeLayout, TREE_CARD_WIDTH, type TreeLayoutResult } from "./treeLayout";
import { useTreeChatOffscreenCulling } from "./useTreeChatCanvasPerf";

const ABSOLUTE_MIN_ZOOM = 0.012;
const DEFAULT_MIN_ZOOM = 0.05;
const MAX_ZOOM = 1.85;
const ZOOM_STOPS = [
  0.05, 0.08, 0.13, 0.2, 0.28, 0.42, 0.55, 0.65, 0.8, 1, 1.15, 1.35, 1.6, 1.85,
] as const;
const ZOOM_EPSILON = 0.005;
const VIEWPORT_MARGIN = 36;
const VIEWPORT_BOTTOM_CLEARANCE = 64;
const MIN_RESPONSIVE_CARD_WIDTH = 296;
const WHEEL_COMMIT_DELAY_MS = 140;
const WHEEL_ZOOM_SENSITIVITY = 0.00125;
const RESTING_UNITY_ZOOM_EPSILON = 1e-6;
const EMPTY_DOUBLE_TAP_MS = 340;
const EMPTY_DOUBLE_TAP_DISTANCE = 28;
const VIEWPORT_REPORT_DEBOUNCE_MS = 220;
const EMPTY_ASSISTANT_AVATAR: TreeChatAssistantAvatarInfo = {};

function syncTreeChatZoomSurfaceDom(input: {
  readonly stage: HTMLDivElement | null;
  readonly zoomCanvas: HTMLCanvasElement | null;
  readonly viewport: HTMLDivElement | null;
  readonly viewportSize: { readonly width: number; readonly height: number };
  readonly layout: TreeLayoutResult;
  readonly camera: TreeChatCameraState;
  readonly doneById: ReadonlyMap<TreeNodeId, TreeChatNodeDoneState>;
  readonly hoveredNodeId: TreeNodeId | null;
  readonly hideResolved: boolean;
  readonly pinnedUnreadIds: ReadonlySet<TreeNodeId>;
  readonly resolvedTheme: string;
}): void {
  const { stage, zoomCanvas, viewport, viewportSize, layout, camera } = input;
  const zoomedOut = camera.zoom < TREE_CHAT_READ_ZOOM && layout.nodes.length > 0;
  if (viewport) {
    viewport.dataset.zoomMode = zoomedOut ? "overview" : "read";
  }
  if (!zoomedOut) {
    if (stage) {
      stage.style.visibility = "";
      stage.style.pointerEvents = "";
    }
    if (zoomCanvas) {
      zoomCanvas.style.display = "none";
    }
    return;
  }
  if (stage) {
    stage.style.visibility = "hidden";
    stage.style.pointerEvents = "none";
  }
  if (zoomCanvas && viewport && viewportSize.width > 0 && viewportSize.height > 0) {
    zoomCanvas.style.display = "block";
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    drawTreeChatZoomCanvas({
      canvas: zoomCanvas,
      width: viewportSize.width,
      height: viewportSize.height,
      dpr,
      layout,
      camera,
      doneById: input.doneById,
      hoveredNodeId: input.hoveredNodeId,
      hideResolved: input.hideResolved,
      pinnedUnreadIds: input.pinnedUnreadIds,
      palette: readTreeChatZoomPalette(viewport, input.resolvedTheme),
    });
  }
}

interface ZoomHoverPreview {
  readonly node: TreeChatNode;
  readonly localX: number;
  readonly localY: number;
}

interface ActivePan {
  readonly pointerId: number;
  readonly startClientX: number;
  readonly startClientY: number;
  readonly startCameraX: number;
  readonly startCameraY: number;
  readonly moved: boolean;
}

interface ActivePinch {
  readonly pointerIds: readonly [number, number];
  readonly startDistance: number;
  readonly startZoom: number;
  readonly anchorWorldX: number;
  readonly anchorWorldY: number;
}

interface KnownNodesState {
  readonly scopeKey: string | null;
  readonly updatedSeqById: ReadonlyMap<TreeNodeId, number>;
  readonly spawnOrigins: ReadonlyMap<TreeNodeId, { readonly x: number; readonly y: number }>;
}

const EMPTY_KNOWN_NODES: KnownNodesState = {
  scopeKey: null,
  updatedSeqById: new Map(),
  spawnOrigins: new Map(),
};

const EMPTY_NODES: ReadonlyArray<TreeChatNode> = [];
const EMPTY_COMPACTIONS: ReadonlyArray<{ readonly createdAt: string }> = [];

const visibleNodesCache = new WeakMap<ReadonlyArray<TreeChatNode>, ReadonlyArray<TreeChatNode>>();

function getCachedVisibleNodes(nodes: ReadonlyArray<TreeChatNode>): ReadonlyArray<TreeChatNode> {
  const cached = visibleNodesCache.get(nodes);
  if (cached !== undefined) return cached;
  const visible = projectVisibleTreeChatNodes(nodes).nodes;
  visibleNodesCache.set(nodes, visible);
  return visible;
}

interface CachedTreeLayoutEntry {
  readonly heightsById: Readonly<Record<string, number>>;
  readonly cardWidth: number;
  readonly result: TreeLayoutResult;
}

const treeLayoutCache = new WeakMap<ReadonlyArray<TreeChatNode>, CachedTreeLayoutEntry>();

function getCachedTreeLayout(
  nodes: ReadonlyArray<TreeChatNode>,
  heightsById: Readonly<Record<string, number>>,
  cardWidth: number,
): TreeLayoutResult {
  const cached = treeLayoutCache.get(nodes);
  if (
    cached !== undefined &&
    cached.heightsById === heightsById &&
    cached.cardWidth === cardWidth
  ) {
    return cached.result;
  }
  const result = computeTreeLayout(nodes, heightsById, { cardWidth });
  treeLayoutCache.set(nodes, { heightsById, cardWidth, result });
  return result;
}

function formatStageTransform(camera: TreeChatCameraState, composited: boolean): string {
  if (composited) {
    return `translate3d(${camera.x}px, ${camera.y}px, 0) scale(${camera.zoom})`;
  }
  return Math.abs(camera.zoom - 1) < RESTING_UNITY_ZOOM_EPSILON
    ? `translate(${camera.x}px, ${camera.y}px)`
    : `translate(${camera.x}px, ${camera.y}px) scale(${camera.zoom})`;
}

function applyStageTransform(
  stage: HTMLDivElement | null,
  camera: TreeChatCameraState,
  options: { readonly composited: boolean; readonly animatePan: boolean },
): void {
  if (!stage) return;
  stage.dataset.animatePan = options.animatePan ? "true" : "false";
  stage.style.willChange = options.composited ? "transform" : "";
  stage.style.transform = formatStageTransform(camera, options.composited);
}

function readTransitionCamera(stage: HTMLDivElement | null): TreeChatCameraState | null {
  if (stage?.dataset.animatePan !== "true" || stage.getAnimations().length === 0) return null;
  const matrix = new DOMMatrixReadOnly(getComputedStyle(stage).transform);
  return { x: matrix.e, y: matrix.f, zoom: matrix.a };
}

function syncViewportCameraDataset(
  viewport: HTMLDivElement | null,
  camera: TreeChatCameraState,
): void {
  if (!viewport) return;
  viewport.dataset.cameraX = String(camera.x);
  viewport.dataset.cameraY = String(camera.y);
  viewport.dataset.cameraZoom = camera.zoom.toFixed(2);
}

function isActiveCameraGesture(
  pan: ActivePan | null,
  pinch: ActivePinch | null,
  wheelTimer: number | null,
): boolean {
  return pan?.moved === true || pinch !== null || wheelTimer !== null;
}

function syncPanOverlayDom(
  viewport: HTMLDivElement | null,
  overlay: HTMLDivElement | null,
  dragging: boolean,
  spaceHeld: boolean,
): void {
  if (viewport) {
    viewport.dataset.panning = dragging ? "true" : "false";
  }
  if (!overlay) return;
  if (dragging) {
    overlay.style.display = "block";
    overlay.style.cursor = "grabbing";
  } else if (spaceHeld) {
    overlay.style.display = "block";
    overlay.style.cursor = "grab";
  } else {
    overlay.style.display = "";
    overlay.style.cursor = "";
  }
}

function clampZoom(value: number, minZoom = DEFAULT_MIN_ZOOM): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(MAX_ZOOM, Math.max(minZoom, value));
}

function stepZoom(
  currentZoom: number,
  direction: "in" | "out",
  minZoom = DEFAULT_MIN_ZOOM,
): number {
  if (direction === "in") {
    for (const stop of ZOOM_STOPS) {
      if (stop > currentZoom + ZOOM_EPSILON) return stop;
    }
    return MAX_ZOOM;
  }
  for (let index = ZOOM_STOPS.length - 1; index >= 0; index -= 1) {
    const stop = ZOOM_STOPS[index]!;
    if (stop >= minZoom - ZOOM_EPSILON && stop < currentZoom - ZOOM_EPSILON) {
      return Math.max(minZoom, stop);
    }
  }
  return minZoom;
}

function computeFitZoom(
  layout: TreeLayoutResult,
  viewportWidth: number,
  viewportHeight: number,
): number {
  if (layout.nodes.length === 0 || viewportWidth <= 0 || viewportHeight <= 0) {
    return DEFAULT_MIN_ZOOM;
  }
  const padX = 24;
  const padTop = 24;
  const padBottom = VIEWPORT_BOTTOM_CLEARANCE;
  const availWidth = Math.max(1, viewportWidth - padX * 2);
  const availHeight = Math.max(1, viewportHeight - padTop - padBottom);
  const contentWidth = Math.max(1, layout.bounds.width);
  const contentHeight = Math.max(1, layout.bounds.height);
  return Math.max(
    ABSOLUTE_MIN_ZOOM,
    Math.min(1, availWidth / contentWidth, availHeight / contentHeight),
  );
}

function computeMinZoom(
  layout: TreeLayoutResult,
  viewportWidth: number,
  viewportHeight: number,
): number {
  const fitZoom = computeFitZoom(layout, viewportWidth, viewportHeight);
  return Math.max(ABSOLUTE_MIN_ZOOM, Math.min(DEFAULT_MIN_ZOOM, fitZoom * 0.78));
}

function omitRecordKey<T>(
  record: Readonly<Record<string, T>>,
  key: string,
): Readonly<Record<string, T>> {
  if (!(key in record)) return record;
  const next: Record<string, T> = {};
  for (const [entryKey, value] of Object.entries(record)) {
    if (entryKey !== key) {
      next[entryKey] = value;
    }
  }
  return next;
}

function latestCompactionTimestampMs(
  compactions: ReadonlyArray<{ readonly createdAt: string }>,
): number | null {
  let latest: number | null = null;
  for (const boundary of compactions) {
    const parsed = Date.parse(boundary.createdAt);
    if (Number.isFinite(parsed) && (latest === null || parsed > latest)) {
      latest = parsed;
    }
  }
  return latest;
}

function computeResponsiveCardWidth(viewportWidth: number): number {
  if (viewportWidth > 0 && viewportWidth < TREE_CARD_WIDTH + 24) {
    return Math.max(MIN_RESPONSIVE_CARD_WIDTH, viewportWidth - 24);
  }
  return TREE_CARD_WIDTH;
}

function computeCenteredCamera(
  layout: TreeLayoutResult,
  viewportWidth: number,
): TreeChatCameraState {
  let latestNode = layout.nodes[0]!;
  for (const placed of layout.nodes) {
    if (placed.node.seq > latestNode.node.seq) {
      latestNode = placed;
    }
  }
  const activeComponentId = latestNode.componentId;
  const componentNodes = layout.nodes.filter((placed) => placed.componentId === activeComponentId);
  const focusRoot =
    componentNodes.find((placed) => placed.primaryParentId === null) ?? componentNodes[0]!;

  let compMinX = Number.POSITIVE_INFINITY;
  let compMaxX = Number.NEGATIVE_INFINITY;
  for (const placed of componentNodes) {
    if (placed.x < compMinX) compMinX = placed.x;
    if (placed.x + placed.width > compMaxX) compMaxX = placed.x + placed.width;
  }
  const cardWidth = focusRoot.width;
  const compSpanWidth = Math.max(compMaxX - compMinX, cardWidth);
  const initialZoom =
    viewportWidth >= cardWidth + 24 ? 1 : clampZoom((viewportWidth - 24) / cardWidth);
  const fitsHorizontally = compSpanWidth * initialZoom <= viewportWidth - 16;
  const focusCenterX = fitsHorizontally
    ? (compMinX + compMaxX) / 2
    : focusRoot.x + focusRoot.width / 2;
  const nextX = Math.round(viewportWidth / 2 - focusCenterX * initialZoom);
  const nextY = Math.round(24 - focusRoot.y * initialZoom);
  return { x: nextX, y: nextY, zoom: initialZoom };
}

function computeFitAllCamera(
  layout: TreeLayoutResult,
  viewportWidth: number,
  viewportHeight: number,
): TreeChatCameraState {
  const padTop = 24;
  const padBottom = VIEWPORT_BOTTOM_CLEARANCE;
  const availHeight = Math.max(1, viewportHeight - padTop - padBottom);
  const fitZoom = computeFitZoom(layout, viewportWidth, viewportHeight);
  const centerX = layout.bounds.minX + layout.bounds.width / 2;
  const centerY = layout.bounds.minY + layout.bounds.height / 2;
  return {
    x: Math.round(viewportWidth / 2 - centerX * fitZoom),
    y: Math.round(padTop + availHeight / 2 - centerY * fitZoom),
    zoom: fitZoom,
  };
}

function computeRevealPanDelta(
  targetRect: {
    readonly left: number;
    readonly right: number;
    readonly top: number;
    readonly bottom: number;
    readonly width: number;
    readonly height: number;
  },
  viewportRect: {
    readonly left: number;
    readonly right: number;
    readonly top: number;
    readonly bottom: number;
    readonly width: number;
    readonly height: number;
  },
  pad: number,
  bottomClearance: number,
): { readonly dx: number; readonly dy: number } {
  const minLeft = viewportRect.left + pad;
  const maxRight = viewportRect.right - pad;
  const availW = maxRight - minLeft;
  let dx = 0;
  if (targetRect.width > availW) {
    if (targetRect.left > minLeft) dx = minLeft - targetRect.left;
    else if (targetRect.right < maxRight) dx = maxRight - targetRect.right;
  } else {
    if (targetRect.left < minLeft) dx = minLeft - targetRect.left;
    else if (targetRect.right > maxRight) dx = maxRight - targetRect.right;
  }

  const minTop = viewportRect.top + pad;
  const maxBottom = viewportRect.bottom - bottomClearance;
  const availH = maxBottom - minTop;
  let dy = 0;
  if (targetRect.height > availH) {
    if (targetRect.top < minTop) dy = minTop - targetRect.top;
    else if (targetRect.top > minTop && targetRect.bottom > maxBottom) {
      dy = Math.max(minTop - targetRect.top, maxBottom - targetRect.bottom);
    }
  } else {
    if (targetRect.top < minTop) dy = minTop - targetRect.top;
    else if (targetRect.bottom > maxBottom) dy = maxBottom - targetRect.bottom;
  }

  return { dx, dy };
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    target.isContentEditable ||
    target.getAttribute("role") === "textbox" ||
    target.closest('[role="textbox"]') !== null
  );
}

function trySetPointerCapture(target: HTMLElement, pointerId: number): void {
  try {
    target.setPointerCapture(pointerId);
  } catch {
    // Synthetic or already-released pointers throw NotFoundError.
  }
}

function tryReleasePointerCapture(target: HTMLElement, pointerId: number): void {
  try {
    if (target.hasPointerCapture(pointerId)) {
      target.releasePointerCapture(pointerId);
    }
  } catch {
    // Ignore stale pointer release errors.
  }
}

function canDescendantConsumeWheel(
  target: EventTarget | null,
  boundary: HTMLElement,
  deltaX: number,
  deltaY: number,
): boolean {
  const checkVertical = Math.abs(deltaY) >= Math.abs(deltaX) && deltaY !== 0;
  const checkHorizontal = deltaX !== 0;
  if (!checkVertical && !checkHorizontal) return false;
  let el: Element | null =
    target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  while (el !== null && el !== boundary) {
    const slot = el.getAttribute("data-slot");
    if (slot === "tree-chat-stage") break;
    if (slot === "tree-chat-card" || el.tagName === "ARTICLE") {
      el = el.parentElement;
      continue;
    }
    if (
      slot === "tree-chat-card-body" &&
      !checkHorizontal &&
      el.getAttribute("data-scrollable-y") === "false"
    ) {
      el = el.parentElement;
      continue;
    }
    const style = window.getComputedStyle(el);
    if (checkVertical) {
      const verticalScrollable =
        (style.overflowY === "auto" || style.overflowY === "scroll") &&
        el.scrollHeight > el.clientHeight + 1;
      if (verticalScrollable) {
        const canScrollUp = deltaY < 0 && el.scrollTop > 0;
        const canScrollDown = deltaY > 0 && el.scrollTop + el.clientHeight < el.scrollHeight - 1;
        if (
          canScrollUp ||
          canScrollDown ||
          el.tagName === "TEXTAREA" ||
          slot === "tree-chat-card-body"
        ) {
          return true;
        }
      }
    }
    if (checkHorizontal) {
      const horizontalScrollable =
        (style.overflowX === "auto" || style.overflowX === "scroll") &&
        el.scrollWidth > el.clientWidth + 1;
      if (horizontalScrollable) {
        const canScrollLeft = deltaX < 0 && el.scrollLeft > 0;
        const canScrollRight = deltaX > 0 && el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
        if (canScrollLeft || canScrollRight) {
          return true;
        }
      }
    }
    el = el.parentElement;
  }
  return false;
}

function extractFailureMessage(cause: unknown): string {
  if (cause instanceof Error && cause.message.trim().length > 0) {
    return cause.message;
  }
  if (typeof cause === "object" && cause !== null && "message" in cause) {
    const msg = (cause as { readonly message?: unknown }).message;
    if (typeof msg === "string" && msg.trim().length > 0) {
      return msg;
    }
  }
  return "";
}

function addIdsToSet(
  prev: ReadonlySet<TreeNodeId>,
  ids: Iterable<TreeNodeId>,
): ReadonlySet<TreeNodeId> {
  let next: Set<TreeNodeId> | null = null;
  for (const id of ids) {
    if (!prev.has(id)) {
      next ??= new Set(prev);
      next.add(id);
    }
  }
  return next ?? prev;
}

function pruneSetIds(
  prev: ReadonlySet<TreeNodeId>,
  liveIds: ReadonlyMap<TreeNodeId, unknown>,
): ReadonlySet<TreeNodeId> {
  let next: Set<TreeNodeId> | null = null;
  for (const id of prev) {
    if (!liveIds.has(id)) {
      next ??= new Set(prev);
      next.delete(id);
    }
  }
  return next ?? prev;
}

function pruneRecordKeys<T>(
  record: Readonly<Record<string, T>>,
  liveIds: ReadonlyMap<TreeNodeId, unknown>,
): Readonly<Record<string, T>> {
  let changed = false;
  for (const key of Object.keys(record)) {
    if (!liveIds.has(key as TreeNodeId)) {
      changed = true;
      break;
    }
  }
  if (!changed) return record;
  const next: Record<string, T> = {};
  for (const [key, value] of Object.entries(record)) {
    if (liveIds.has(key as TreeNodeId)) {
      next[key] = value;
    }
  }
  return next;
}

function useThreadAssistantAvatar(threadRef: ScopedThreadRef): TreeChatAssistantAvatarInfo {
  const threadShell = useQuietThreadShell(threadRef);
  const providerInstanceId =
    threadShell?.modelSelection.instanceId ?? threadShell?.providerInstanceId ?? null;
  const providers = useAtomValue(serverEnvironment.providersValueAtom(threadRef.environmentId));
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(threadRef.environmentId));

  if (providerInstanceId === null || providers === null || providers === undefined) {
    return EMPTY_ASSISTANT_AVATAR;
  }
  const derived = deriveProviderInstanceEntries(providers);
  const entries = settings ? brandProviderInstanceEntries(derived, settings) : derived;
  const entry = entries.find((candidate) => candidate.instanceId === providerInstanceId);
  const rawProvider = providers.find((candidate) => candidate.instanceId === providerInstanceId);
  return {
    driver: rawProvider?.driver,
    displayName: entry?.displayName ?? rawProvider?.displayName,
    accentColor: entry?.accentColor,
    iconUrl: rawProvider?.iconUrl,
  };
}

function TreeChatRootComposer(props: {
  readonly threadRef: ScopedThreadRef;
  readonly visible: boolean;
  readonly initialDraft: string;
  readonly onDraftChange: (draft: string) => void;
  readonly onClose: () => void;
  readonly onSubmit: (
    text: string,
    voice?: TreeChatVoiceAttachment | undefined,
  ) => Promise<boolean>;
}) {
  const { threadRef, visible, initialDraft, onDraftChange, onClose, onSubmit } = props;
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [draft, setDraft] = useState(initialDraft);
  const [submitting, setSubmitting] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses root composer textarea with preventScroll when opened
  useLayoutEffect(() => {
    if (!visible) return;
    textareaRef.current?.focus({ preventScroll: true });
  }, [visible]);

  const handleSubmit = async (voice?: TreeChatVoiceAttachment): Promise<boolean> => {
    const trimmed = draft.trim();
    if ((trimmed.length === 0 && voice === undefined) || submitting) return false;
    setSubmitting(true);
    const succeeded = await onSubmit(trimmed, voice);
    setSubmitting(false);
    if (succeeded) {
      setDraft("");
      onDraftChange("");
      onClose();
    }
    return succeeded;
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposingKeyEvent(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !isCoarsePointerDevice()) {
      event.preventDefault();
      void handleSubmit();
    }
  };

  return (
    <div
      data-slot="tree-chat-root-composer"
      className="absolute right-3 bottom-14 z-20 max-h-[calc(100%-64px)] w-[min(380px,calc(100%-24px))] cursor-default overflow-y-auto rounded-xl border border-border/80 bg-popover p-2.5 shadow-md select-text dark:border-white/15 dark:shadow-xl dark:shadow-black/65"
      onPointerDown={(event) => event.stopPropagation()}
    >
      <textarea
        ref={textareaRef}
        data-slot="tree-chat-root-input"
        rows={2}
        value={draft}
        placeholder="New topic..."
        onChange={(event) => {
          const nextValue = event.target.value;
          setDraft(nextValue);
          onDraftChange(nextValue);
        }}
        onKeyDown={handleKeyDown}
        className={cn(TREE_CHAT_COMPOSER_TEXTAREA_CLASS, "min-h-[2lh]")}
      />
      <div className="mt-1.5 flex items-center justify-between gap-1.5">
        <TreeChatVoiceComposerControl
          environmentId={threadRef.environmentId}
          ownerKey={`tree-chat-root-floating:${threadRef.threadId}`}
          text={draft}
          textareaRef={textareaRef}
          onTextChange={(nextValue) => {
            setDraft(nextValue);
            onDraftChange(nextValue);
          }}
          onSubmitVoice={handleSubmit}
          disabled={submitting}
        />
        <div className="flex items-center gap-1.5">
          <Button type="button" size="sm" variant="ghost-muted" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            variant="default"
            data-slot="tree-chat-root-submit"
            disabled={submitting || draft.trim().length === 0}
            onClick={() => void handleSubmit()}
          >
            <SendHorizontal className="size-3.5" />
            <span>Send</span>
          </Button>
        </div>
      </div>
    </div>
  );
}

export function TreeChatPanel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly visible: boolean;
}) {
  const { threadRef, visible } = props;
  const status = useTreeChatPanelStatus(threadRef.environmentId);
  const enabled = status === "on";
  const result = useTreeChatSnapshot(threadRef, enabled);
  const [seenState, setSeenState] = useTreeChatSeenState(threadRef.environmentId);
  const assistantAvatar = useThreadAssistantAvatar(threadRef);
  const threadShell = useQuietThreadShell(threadRef);
  const threadProject = useProject(
    threadShell ? scopeProjectRef(threadRef.environmentId, threadShell.projectId) : null,
  );
  const cwd = threadShell?.worktreePath ?? threadProject?.workspaceRoot ?? undefined;
  const resolvedTheme = useRenderedAppearance();

  const threadScopeKey = `${threadRef.environmentId}:${threadRef.threadId}`;
  const [activeScopeKey, setActiveScopeKey] = useState(threadScopeKey);
  const initialView = readTreeChatViewState(threadScopeKey);

  const [viewportEl, setViewportEl] = useState<HTMLDivElement | null>(null);
  const [zoomCanvasEl, setZoomCanvasEl] = useState<HTMLCanvasElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const panOverlayRef = useRef<HTMLDivElement | null>(null);
  const focusSinkRef = useRef<HTMLDivElement | null>(null);
  const rootTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const richTooltipRef = useRef<TreeChatRichTooltipHandle | null>(null);
  const panRef = useRef<ActivePan | null>(null);
  const pointersRef = useRef<Map<number, { readonly x: number; readonly y: number }>>(new Map());
  const pinchRef = useRef<ActivePinch | null>(null);
  const activeScopeRef = useRef<string>(threadScopeKey);
  const cameraInteractionVersionRef = useRef(0);
  const spaceHeldRef = useRef(false);
  const middlePanActiveRef = useRef(false);
  const suppressClickUntilRef = useRef(0);
  const liveCameraRafRef = useRef<number | null>(null);
  const wheelCommitTimerRef = useRef<number | null>(null);
  const anchorAppliedRef = useRef(false);
  const lastEmptyTapRef = useRef<{
    readonly x: number;
    readonly y: number;
    readonly time: number;
  } | null>(null);
  const hoveredZoomNodeIdRef = useRef<TreeNodeId | null>(null);
  const lastReportedViewportSigRef = useRef<string | null>(null);
  const pendingFocusStateRef = useRef<{ userFocus: boolean; focusReveal: boolean }>({
    userFocus: false,
    focusReveal: false,
  });

  const [viewportSize, setViewportSize] = useState<{
    readonly width: number;
    readonly height: number;
  }>({ width: 0, height: 0 });
  const [camera, setCamera] = useState<TreeChatCameraState>(initialView.camera);
  const [framedCardWidth, setFramedCardWidth] = useState(initialView.framedCardWidth);
  const [animateCamera, setAnimateCamera] = useState(false);
  const [heightsById, setHeightsById] = useState<Readonly<Record<string, number>>>({});
  const [focusedNodeId, setFocusedNodeId] = useState<TreeNodeId | null>(initialView.focusedNodeId);
  const [composerByNodeId, setComposerByNodeId] = useState<
    Readonly<Record<string, TreeCardComposerMode>>
  >(initialView.composerByNodeId);
  const [draftByNodeId, setDraftByNodeId] = useState<Readonly<Record<string, string>>>(
    initialView.draftByNodeId,
  );
  const [rootComposerOpen, setRootComposerOpen] = useState(initialView.rootComposerOpen);
  const [rootDraft, setRootDraft] = useState(initialView.rootDraft);
  const [hideResolved, setHideResolved] = useState(initialView.hideResolved);
  const [rootSubmitting, setRootSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [pendingUserFocusId, setPendingUserFocusId] = useState<TreeNodeId | null>(null);
  const [pendingReveal, setPendingReveal] = useState<{
    readonly nodeId: TreeNodeId;
    readonly kind: "card" | "composer";
  } | null>(null);
  const [hoveredZoomPreview, setHoveredZoomPreview] = useState<ZoomHoverPreview | null>(null);
  const [contextMenuTarget, setContextMenuTarget] = useState<TreeChatContextMenuTarget | null>(
    null,
  );
  const [lightboxImage, setLightboxImage] = useState<TreeChatLightboxImage | null>(null);
  const [sessionUnseenIds, setSessionUnseenIds] = useState<ReadonlySet<TreeNodeId>>(
    () => new Set(),
  );
  const [offscreenUnseenIds, setOffscreenUnseenIds] = useState<ReadonlySet<TreeNodeId>>(
    () => new Set(),
  );
  const [knownNodes, setKnownNodes] = useState<KnownNodesState>(EMPTY_KNOWN_NODES);

  const cameraRef = useRef<TreeChatCameraState>(camera);

  if (activeScopeKey !== threadScopeKey) {
    const nextView = readTreeChatViewState(threadScopeKey);
    setActiveScopeKey(threadScopeKey);
    setCamera(nextView.camera);
    setFramedCardWidth(nextView.framedCardWidth);
    setAnimateCamera(false);
    setHeightsById({});
    setFocusedNodeId(nextView.focusedNodeId);
    setComposerByNodeId(nextView.composerByNodeId);
    setDraftByNodeId(nextView.draftByNodeId);
    setRootComposerOpen(nextView.rootComposerOpen);
    setRootDraft(nextView.rootDraft);
    setHideResolved(nextView.hideResolved);
    setRootSubmitting(false);
    setErrorMessage(null);
    setPendingUserFocusId(null);
    setPendingReveal(null);
    setHoveredZoomPreview(null);
    setContextMenuTarget(null);
    setLightboxImage(null);
    setSessionUnseenIds(new Set());
    setOffscreenUnseenIds(new Set());
    setKnownNodes(EMPTY_KNOWN_NODES);
  }

  const snapshot = AsyncResult.getOrElse(result, () => null);
  const subscriptionFailed = AsyncResult.isFailure(result);
  const nodes: ReadonlyArray<TreeChatNode> = snapshot?.nodes ?? EMPTY_NODES;
  const visibleNodes = getCachedVisibleNodes(nodes);
  const compactions = snapshot?.compactions ?? EMPTY_COMPACTIONS;
  const cardWidth = computeResponsiveCardWidth(viewportSize.width);
  const layout = getCachedTreeLayout(nodes, heightsById, cardWidth);
  const doneById = computeTreeChatDoneState(visibleNodes);
  const pinnedUnreadIds = getPinnedUnreadNodeIds(visibleNodes);
  const minZoom = computeMinZoom(layout, viewportSize.width, viewportSize.height);

  const getStage = useStableCallback(() => stageRef.current);
  const getLiveCamera = useStableCallback(() => cameraRef.current);
  const getMinZoom = useStableCallback(() => minZoom);
  const isGestureActive = useStableCallback(() =>
    isActiveCameraGesture(panRef.current, pinchRef.current, wheelCommitTimerRef.current),
  );
  const applyAnchoredCamera = useStableCallback((nextCam: TreeChatCameraState) => {
    anchorAppliedRef.current = true;
    cameraRef.current = nextCam;
    applyStageTransform(stageRef.current, nextCam, { composited: false, animatePan: false });
    syncViewportCameraDataset(viewportEl, nextCam);
    updateTreeChatViewCamera(threadScopeKey, nextCam);
    setAnimateCamera(false);
    setCamera((prev) =>
      prev.x === nextCam.x && prev.y === nextCam.y && prev.zoom === nextCam.zoom ? prev : nextCam,
    );
  });
  const {
    onLiveCameraApplied,
    onGestureStart,
    pinFindRevealedCard,
    resetForThreadSwitch,
    captureCardAnchor,
    clearCardAnchor,
  } = useTreeChatOffscreenCulling({
    getStage,
    visible,
    viewportWidth: viewportSize.width,
    viewportHeight: viewportSize.height,
    layout,
    cardWidth,
    heightsById,
    focusedNodeId,
    composerByNodeId,
    camera,
    getLiveCamera,
    isGestureActive,
    applyAnchoredCamera,
  });

  const syncZoomSurface = (liveCamera: TreeChatCameraState, hoveredId: TreeNodeId | null) => {
    syncTreeChatZoomSurfaceDom({
      stage: stageRef.current,
      zoomCanvas: zoomCanvasEl,
      viewport: viewportEl,
      viewportSize,
      layout,
      camera: liveCamera,
      doneById,
      hoveredNodeId: hoveredId,
      hideResolved,
      pinnedUnreadIds,
      resolvedTheme,
    });
  };
  const stableSyncZoomSurfaceDom = useStableCallback(syncZoomSurface);

  const collapseFocusedCard = () => {
    if (focusedNodeId === null && Object.keys(composerByNodeId).length === 0) return;
    if (focusedNodeId !== null) {
      captureCardAnchor(focusedNodeId);
    }
    setFocusedNodeId(null);
    setComposerByNodeId({});
    setPendingReveal(null);
  };

  const collapseForZoomOut = () => {
    clearCardAnchor();
    if (focusedNodeId !== null) {
      setFocusedNodeId(null);
    }
    if (Object.keys(composerByNodeId).length > 0) {
      setComposerByNodeId({});
    }
    if (rootComposerOpen) {
      setRootComposerOpen(false);
    }
    if (pendingReveal !== null) {
      setPendingReveal(null);
    }
  };
  const stableCollapseForZoomOut = useStableCallback(collapseForZoomOut);

  const handleHeightChange = (nodeId: TreeNodeId, height: number) => {
    setHeightsById((prev) => (prev[nodeId] === height ? prev : { ...prev, [nodeId]: height }));
  };

  const handleFocusNode = (
    nodeId: TreeNodeId,
    options?: { readonly reveal?: "article" | "composer" | "none" },
  ) => {
    if (
      spaceHeldRef.current ||
      panRef.current?.moved === true ||
      performance.now() <= suppressClickUntilRef.current
    ) {
      return;
    }
    lastEmptyTapRef.current = null;
    if (focusedNodeId !== nodeId) {
      if (cameraRef.current.zoom >= TREE_CHAT_READ_ZOOM) {
        captureCardAnchor(nodeId);
      }
      if (options?.reveal === "composer") {
        setPendingReveal({ nodeId, kind: "composer" });
      }
    }
    setFocusedNodeId(nodeId);
    setSessionUnseenIds((prev) => {
      if (!prev.has(nodeId)) return prev;
      const next = new Set(prev);
      next.delete(nodeId);
      return next;
    });
    setOffscreenUnseenIds((prev) => {
      if (!prev.has(nodeId)) return prev;
      const next = new Set(prev);
      next.delete(nodeId);
      return next;
    });
  };

  const handleOpenComposer = (nodeId: TreeNodeId, mode: TreeCardComposerMode) => {
    const targetNode = nodes.find((candidate) => candidate.id === nodeId);
    if (targetNode === undefined) return;
    if (focusedNodeId !== nodeId && cameraRef.current.zoom >= TREE_CHAT_READ_ZOOM) {
      captureCardAnchor(nodeId);
    }
    setFocusedNodeId(nodeId);
    setComposerByNodeId((prev) => ({ ...prev, [nodeId]: mode }));
    setPendingReveal({ nodeId, kind: "composer" });
    if (mode.kind === "edit") {
      updateTreeChatViewDraft(threadScopeKey, nodeId, targetNode.text);
      setDraftByNodeId((prev) => ({ ...prev, [nodeId]: targetNode.text }));
    } else if (composerByNodeId[nodeId]?.kind === "edit") {
      updateTreeChatViewDraft(threadScopeKey, nodeId, "");
      setDraftByNodeId((prev) => ({ ...prev, [nodeId]: "" }));
    }
  };

  const handleClearQuote = (nodeId: TreeNodeId) => {
    setComposerByNodeId((prev) => {
      const existing = prev[nodeId];
      if (existing?.kind !== "reply" || existing.quote === null) return prev;
      return { ...prev, [nodeId]: { kind: "reply", quote: null } };
    });
  };

  const handleDraftChange = (nodeId: TreeNodeId, nextDraft: string) => {
    updateTreeChatViewDraft(threadScopeKey, nodeId, nextDraft);
  };

  const handleCloseComposer = (nodeId: TreeNodeId) => {
    updateTreeChatViewDraft(threadScopeKey, nodeId, "");
    setComposerByNodeId((prev) => omitRecordKey(prev, nodeId));
    setDraftByNodeId((prev) => omitRecordKey(prev, nodeId));
  };

  const handleSubmitNode = async (input: {
    readonly parentIds: ReadonlyArray<TreeNodeId>;
    readonly text: string;
    readonly quote: string | null;
    readonly voice?: TreeChatVoiceAttachment | undefined;
  }): Promise<boolean> => {
    const submitScopeKey = threadScopeKey;
    const interactionVersionAtSubmit = cameraInteractionVersionRef.current;
    setErrorMessage(null);
    const clientRequestId = randomUUID();
    const clampedQuote = input.quote === null ? null : clampTreeChatQuote(input.quote);
    const outcome = await postTreeChatUserNode(threadRef.environmentId, {
      threadId: threadRef.threadId,
      parentIds: [...input.parentIds],
      text: input.text,
      ...(clampedQuote === null || clampedQuote.length === 0 ? {} : { quote: clampedQuote }),
      ...(input.voice === undefined ? {} : { voice: input.voice }),
      clientRequestId,
    });
    if (activeScopeRef.current !== submitScopeKey) {
      return outcome._tag === "Success";
    }
    if (outcome._tag === "Success") {
      if (cameraInteractionVersionRef.current === interactionVersionAtSubmit) {
        const replyParentId = input.parentIds[0];
        if (replyParentId !== undefined) {
          // Keep focus and expansion on the parent card and anchor its top-left on screen.
          captureCardAnchor(replyParentId);
          setFocusedNodeId(replyParentId);
        } else {
          setPendingUserFocusId(outcome.value.node.id);
        }
      }
      return true;
    }
    if (outcome._tag === "Failure") {
      const detail = extractFailureMessage(outcome.cause);
      if (detail.startsWith("Saved card ")) {
        setErrorMessage("Message saved, but the assistant could not reply.");
        return true;
      }
      setErrorMessage("Could not send message.");
      return false;
    }
    return false;
  };

  const handleSubmitEdit = async (input: {
    readonly nodeId: TreeNodeId;
    readonly text: string;
  }): Promise<boolean> => {
    const submitScopeKey = threadScopeKey;
    setErrorMessage(null);
    captureCardAnchor(input.nodeId);
    const outcome = await editTreeChatUserNode(threadRef.environmentId, {
      threadId: threadRef.threadId,
      nodeId: input.nodeId,
      text: input.text,
      clientRequestId: randomUUID(),
    });
    if (activeScopeRef.current !== submitScopeKey) {
      return outcome._tag === "Success";
    }
    if (outcome._tag === "Success") {
      return true;
    }
    if (outcome._tag === "Failure") {
      const detail = extractFailureMessage(outcome.cause);
      if (detail.startsWith("Saved card ")) {
        setErrorMessage("Edit saved, but the assistant could not be notified.");
        return true;
      }
      setErrorMessage("Could not save edit.");
      return false;
    }
    return false;
  };

  const handleToggleReaction = (
    nodeId: TreeNodeId,
    emoji: TreeChatReactionEmoji,
    active: boolean,
  ) => {
    const submitScopeKey = threadScopeKey;
    setErrorMessage(null);
    captureCardAnchor(focusedNodeId ?? nodeId);
    void setTreeChatReaction(threadRef.environmentId, {
      threadId: threadRef.threadId,
      nodeId,
      emoji,
      active,
    }).then((outcome) => {
      if (activeScopeRef.current !== submitScopeKey) return;
      if (outcome._tag === "Failure") {
        setErrorMessage("Could not update reaction.");
      }
    });
  };

  const handleToggleDone = (nodeId: TreeNodeId, doneOverride: TreeChatDoneOverride | null) => {
    const submitScopeKey = threadScopeKey;
    setErrorMessage(null);
    void setTreeChatDoneOverride(threadRef.environmentId, {
      threadId: threadRef.threadId,
      nodeId,
      doneOverride,
    }).then((outcome) => {
      if (activeScopeRef.current !== submitScopeKey) return;
      if (outcome._tag === "Failure") {
        setErrorMessage("Could not update done state.");
      }
    });
  };

  const handleCloseContextMenu = useStableCallback(() => setContextMenuTarget(null));

  const runScopedMenuRpc = (
    request: Promise<{ readonly _tag: string }>,
    failureMessage: string,
  ) => {
    const submitScopeKey = threadScopeKey;
    setErrorMessage(null);
    void request.then((outcome) => {
      if (activeScopeRef.current === submitScopeKey && outcome._tag === "Failure") {
        setErrorMessage(failureMessage);
      }
    });
  };

  const handleDispatchAction = (action: TreeChatActionKind, nodeId?: TreeNodeId) =>
    runScopedMenuRpc(
      dispatchTreeChatAction(threadRef.environmentId, {
        threadId: threadRef.threadId,
        action,
        ...(nodeId === undefined ? {} : { nodeId }),
        clientRequestId: randomUUID(),
      }),
      "Could not send request to assistant.",
    );

  const handleExpandConsolidated = (nodeId: TreeNodeId) => {
    clearCardAnchor();
    runScopedMenuRpc(
      expandTreeChatConsolidated(threadRef.environmentId, {
        threadId: threadRef.threadId,
        nodeId,
      }),
      "Could not expand original subtree.",
    );
  };

  const handleSetSubtreeDone = (nodeId: TreeNodeId, targetDone: boolean) => {
    const subtreeIds = collectSubtreeReachableIds(visibleNodes, nodeId);
    const updates = subtreeIds.flatMap((id) => {
      const state = getTreeChatNodeDoneState(doneById, id);
      const nextOverride = computeTargetManualDoneOverride(state, targetDone);
      return nextOverride === state.manualOverride ? [] : [{ id, nextOverride }];
    });
    if (updates.length === 0) return;
    runScopedMenuRpc(
      Promise.all(
        updates.map(({ id, nextOverride }) =>
          setTreeChatDoneOverride(threadRef.environmentId, {
            threadId: threadRef.threadId,
            nodeId: id,
            doneOverride: nextOverride,
          }),
        ),
      ).then((outcomes) => outcomes.find((o) => o._tag === "Failure") ?? { _tag: "Success" }),
      "Could not update subtree done state.",
    );
  };

  const handleCopyCardText = (node: TreeChatNode) => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(node.text).catch(() => {
        setErrorMessage("Could not copy card text.");
      });
    }
  };

  const handleDeleteUserNode = (nodeId: TreeNodeId) => {
    clearCardAnchor();
    runScopedMenuRpc(
      deleteTreeChatUserNode(threadRef.environmentId, {
        threadId: threadRef.threadId,
        nodeId,
      }),
      "Could not delete card.",
    );
  };

  const handleShowRichTooltip = useStableCallback(
    (text: string, clientX: number, clientY: number) => {
      if (
        !visible ||
        panRef.current?.moved === true ||
        pinchRef.current !== null ||
        wheelCommitTimerRef.current !== null
      ) {
        return;
      }
      richTooltipRef.current?.show(text, clientX, clientY);
    },
  );
  const handleHideRichTooltip = useStableCallback(() => {
    richTooltipRef.current?.hide();
  });
  const handlePreviewImage = useStableCallback((image: TreeChatLightboxImage) => {
    richTooltipRef.current?.hide();
    setLightboxImage(image);
  });
  const handleCloseLightbox = useStableCallback(() => {
    setLightboxImage(null);
  });

  if (!visible && lightboxImage !== null) {
    setLightboxImage(null);
  }
  if (!visible && contextMenuTarget !== null) {
    setContextMenuTarget(null);
  }

  const stableHandleHeightChange = useStableCallback(handleHeightChange);
  const stableHandleFocusNode = useStableCallback(handleFocusNode);
  const stableHandleOpenComposer = useStableCallback(handleOpenComposer);
  const stableHandleClearQuote = useStableCallback(handleClearQuote);
  const stableHandleDraftChange = useStableCallback(handleDraftChange);
  const stableHandleCloseComposer = useStableCallback(handleCloseComposer);
  const stableHandleSubmitNode = useStableCallback(handleSubmitNode);
  const stableHandleSubmitEdit = useStableCallback(handleSubmitEdit);
  const stableHandleToggleReaction = useStableCallback(handleToggleReaction);
  const stableHandleToggleDone = useStableCallback(handleToggleDone);

  // Reset transient pointer gesture refs and timers on thread switch or unmount.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resets transient pointer gesture refs and timers on thread switch or unmount
  useLayoutEffect(() => {
    activeScopeRef.current = threadScopeKey;
    panRef.current = null;
    pinchRef.current = null;
    spaceHeldRef.current = false;
    middlePanActiveRef.current = false;
    suppressClickUntilRef.current = 0;
    anchorAppliedRef.current = false;
    lastEmptyTapRef.current = null;
    hoveredZoomNodeIdRef.current = null;
    lastReportedViewportSigRef.current = null;
    richTooltipRef.current?.hide();
    pointersRef.current.clear();
    resetForThreadSwitch();
    const timerId = wheelCommitTimerRef.current;
    if (timerId !== null) {
      wheelCommitTimerRef.current = null;
      window.clearTimeout(timerId);
    }
    const rafId = liveCameraRafRef.current;
    if (rafId !== null) {
      liveCameraRafRef.current = null;
      window.cancelAnimationFrame(rafId);
    }
    syncPanOverlayDom(viewportRef.current, panOverlayRef.current, false, false);
    const nextCamera = readTreeChatViewState(threadScopeKey).camera;
    cameraRef.current = nextCamera;
    applyStageTransform(stageRef.current, nextCamera, { composited: false, animatePan: false });
    syncViewportCameraDataset(viewportRef.current, nextCamera);
    return () => {
      const cleanupTimerId = wheelCommitTimerRef.current;
      if (cleanupTimerId !== null) {
        wheelCommitTimerRef.current = null;
        window.clearTimeout(cleanupTimerId);
      }
      const cleanupRafId = liveCameraRafRef.current;
      if (cleanupRafId !== null) {
        liveCameraRafRef.current = null;
        window.cancelAnimationFrame(cleanupRafId);
      }
    };
  }, [threadScopeKey, resetForThreadSwitch]);

  // Keep refs and stage DOM transform synchronized with committed state without clobbering active gestures.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs imperative gesture refs and stage DOM transform with committed React state
  useLayoutEffect(() => {
    pendingFocusStateRef.current = {
      userFocus: pendingUserFocusId !== null,
      focusReveal: pendingReveal !== null,
    };
    const stage = stageRef.current;
    if (anchorAppliedRef.current) {
      anchorAppliedRef.current = false;
    } else if (
      isActiveCameraGesture(panRef.current, pinchRef.current, wheelCommitTimerRef.current)
    ) {
      applyStageTransform(stage, cameraRef.current, { composited: true, animatePan: false });
      syncViewportCameraDataset(viewportRef.current, cameraRef.current);
    } else {
      cameraRef.current = camera;
      applyStageTransform(stage, camera, { composited: false, animatePan: animateCamera });
      syncViewportCameraDataset(viewportRef.current, camera);
    }
  }, [camera, animateCamera, pendingUserFocusId, pendingReveal]);

  // Redraw the zoomed-out canvas when layout, status, hover, viewport, or theme changes.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronizes imperative <canvas> surface with committed tree layout and camera state
  useLayoutEffect(() => {
    const liveCamera = isActiveCameraGesture(
      panRef.current,
      pinchRef.current,
      wheelCommitTimerRef.current,
    )
      ? cameraRef.current
      : camera;
    syncTreeChatZoomSurfaceDom({
      stage: stageRef.current,
      zoomCanvas: zoomCanvasEl,
      viewport: viewportEl,
      viewportSize,
      layout,
      camera: liveCamera,
      doneById,
      hoveredNodeId: hoveredZoomPreview?.node.id ?? null,
      hideResolved,
      pinnedUnreadIds,
      resolvedTheme,
    });
  }, [
    camera,
    layout,
    doneById,
    hideResolved,
    pinnedUnreadIds,
    viewportSize,
    hoveredZoomPreview,
    resolvedTheme,
    zoomCanvasEl,
    viewportEl,
  ]);

  // Persist per-thread camera, focus, open composers, and unsent drafts across tab/panel unmounts.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes per-thread UI state to in-memory store so tab switches preserve camera and unsent drafts
  useEffect(() => {
    const stored = readTreeChatViewState(threadScopeKey);
    const prunedDrafts =
      snapshot !== null
        ? pruneRecordKeys(stored.draftByNodeId, layout.nodeById)
        : stored.draftByNodeId;
    const persistedCamera = isActiveCameraGesture(
      panRef.current,
      pinchRef.current,
      wheelCommitTimerRef.current,
    )
      ? cameraRef.current
      : camera;
    writeTreeChatViewState(threadScopeKey, {
      camera: persistedCamera,
      framedCardWidth,
      focusedNodeId,
      composerByNodeId,
      draftByNodeId: prunedDrafts,
      rootComposerOpen,
      rootDraft: stored.rootDraft,
      hideResolved,
    });
  }, [
    threadScopeKey,
    snapshot,
    layout,
    camera,
    framedCardWidth,
    focusedNodeId,
    composerByNodeId,
    rootComposerOpen,
    hideResolved,
  ]);

  // Observe viewport size changes (including 0x0 CSS-collapsed shell expansion).
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to viewport ResizeObserver so zero-width collapsed mounts center once expanded
  useLayoutEffect(() => {
    const viewport = viewportEl;
    if (!viewport) return;
    const measure = () => {
      const rect = viewport.getBoundingClientRect();
      const nextWidth = Math.round(rect.width);
      const nextHeight = Math.round(rect.height);
      setViewportSize((prev) =>
        prev.width === nextWidth && prev.height === nextHeight
          ? prev
          : { width: nextWidth, height: nextHeight },
      );
    };
    measure();
    syncPanOverlayDom(
      viewport,
      panOverlayRef.current,
      panRef.current?.moved === true,
      spaceHeldRef.current,
    );
    return observeResize(viewport, measure);
  }, [viewportEl]);

  // Focus empty-tree root composer textarea without letting the browser scroll the clipped canvas viewport.
  const emptyTreeReady = snapshot !== null && visibleNodes.length === 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses empty-tree root composer textarea with preventScroll when opened
  useLayoutEffect(() => {
    if (!visible || !emptyTreeReady) return;
    rootTextareaRef.current?.focus({ preventScroll: true });
  }, [visible, emptyTreeReady]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounced synchronization of settled viewport visibility to server ephemeral state
  useEffect(() => {
    if (
      !visible ||
      snapshot === null ||
      viewportSize.width <= 0 ||
      viewportSize.height <= 0 ||
      isActiveCameraGesture(panRef.current, pinchRef.current, wheelCommitTimerRef.current)
    ) {
      return;
    }
    const viewMode = camera.zoom < TREE_CHAT_READ_ZOOM ? ("overview" as const) : ("read" as const);
    const visibleNodeIds = layout.nodes
      .filter((p) =>
        isTreeCardVisibleInViewport({
          x: p.x,
          y: p.y,
          width: p.width,
          height: p.height,
          cameraX: camera.x,
          cameraY: camera.y,
          zoom: camera.zoom,
          viewportWidth: viewportSize.width,
          viewportHeight: viewportSize.height,
        }),
      )
      .toSorted((l, r) => l.y - r.y || l.x - r.x)
      .map((p) => p.node.id);
    const activeFocusedId =
      focusedNodeId !== null && layout.nodeById.has(focusedNodeId) ? focusedNodeId : null;
    const sig = `${threadScopeKey}|${viewMode}|${activeFocusedId ?? ""}|${visibleNodeIds.join(",")}`;
    if (lastReportedViewportSigRef.current === sig) return;
    const timer = window.setTimeout(() => {
      if (
        activeScopeRef.current !== threadScopeKey ||
        isActiveCameraGesture(panRef.current, pinchRef.current, wheelCommitTimerRef.current)
      ) {
        return;
      }
      lastReportedViewportSigRef.current = sig;
      void reportTreeChatViewport(threadRef.environmentId, {
        threadId: threadRef.threadId,
        focusedNodeId: activeFocusedId,
        visibleNodeIds,
        viewMode,
      });
    }, VIEWPORT_REPORT_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [
    visible,
    snapshot,
    layout,
    camera,
    focusedNodeId,
    viewportSize.width,
    viewportSize.height,
    threadScopeKey,
    threadRef.environmentId,
    threadRef.threadId,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reveal the final layout position, independent of any in-flight card or camera transform
  useEffect(() => {
    if (pendingReveal === null || viewportEl === null) return;
    const frame = requestAnimationFrame(() => {
      setPendingReveal(null);
      if (panRef.current?.moved || pinchRef.current) return;

      const card = viewportEl.querySelector<HTMLElement>(
        `[data-slot="tree-chat-card"][data-node-id="${CSS.escape(pendingReveal.nodeId)}"]`,
      );
      if (!card) return;
      const composer = pendingReveal.kind === "composer";
      const target = card.querySelector<HTMLElement>(
        composer ? '[data-slot="tree-chat-inline-composer"]' : "article",
      );
      if (!target) return;
      const width = viewportEl.clientWidth;
      const height = viewportEl.clientHeight;
      if (width <= 0 || height <= 0) return;
      const base = cameraRef.current;
      const left = base.x + (card.offsetLeft + target.offsetLeft) * base.zoom;
      const top = base.y + (card.offsetTop + target.offsetTop) * base.zoom;
      const targetWidth = target.offsetWidth * base.zoom;
      const targetHeight = target.offsetHeight * base.zoom;
      const { dx, dy } = computeRevealPanDelta(
        {
          left,
          top,
          right: left + targetWidth,
          bottom: top + targetHeight,
          width: targetWidth,
          height: targetHeight,
        },
        { left: 0, top: 0, right: width, bottom: height, width, height },
        composer ? 16 : 20,
        VIEWPORT_BOTTOM_CLEARANCE,
      );
      if (dx === 0 && dy === 0) return;
      if (wheelCommitTimerRef.current !== null) {
        window.clearTimeout(wheelCommitTimerRef.current);
        wheelCommitTimerRef.current = null;
      }
      if (liveCameraRafRef.current !== null) {
        window.cancelAnimationFrame(liveCameraRafRef.current);
        liveCameraRafRef.current = null;
      }
      clearCardAnchor();
      const next = {
        ...base,
        x: Math.round(base.x + dx),
        y: Math.round(base.y + dy),
      };
      cameraRef.current = next;
      setAnimateCamera(true);
      setCamera(next);
    });
    return () => cancelAnimationFrame(frame);
  }, [pendingReveal, viewportEl, clearCardAnchor]);

  // Track held Spacebar for panning from anywhere on the canvas (including over cards).
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to window keydown/keyup/blur to track Space+drag pan modifier cleanly
  useEffect(() => {
    if (!visible) {
      spaceHeldRef.current = false;
      richTooltipRef.current?.hide();
      syncPanOverlayDom(
        viewportRef.current,
        panOverlayRef.current,
        panRef.current?.moved === true,
        false,
      );
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code !== "Space") return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (isEditableTarget(event.target) || isEditableTarget(document.activeElement)) return;
      if (viewportEl && event.target instanceof Node && viewportEl.contains(event.target)) {
        event.preventDefault();
      }
      if (!spaceHeldRef.current) {
        spaceHeldRef.current = true;
        syncPanOverlayDom(
          viewportRef.current,
          panOverlayRef.current,
          panRef.current?.moved === true,
          true,
        );
      }
    };
    const releaseSpace = () => {
      if (spaceHeldRef.current) {
        spaceHeldRef.current = false;
        syncPanOverlayDom(
          viewportRef.current,
          panOverlayRef.current,
          panRef.current?.moved === true,
          false,
        );
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === "Space") releaseSpace();
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", releaseSpace);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", releaseSpace);
      spaceHeldRef.current = false;
      syncPanOverlayDom(
        viewportRef.current,
        panOverlayRef.current,
        panRef.current?.moved === true,
        false,
      );
    };
  }, [visible, viewportEl]);

  // Cancel Linux middle-click primary-selection paste on mouseup/auxclick after middle-mouse pan.
  // Calling preventDefault on pointerdown suppresses mouseup in Chromium and lets paste fire anyway.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches window capture mouseup/auxclick/blur listeners so middle-drag ending outside the panel still suppresses Linux primary-selection paste
  useEffect(() => {
    if (!visible || !viewportEl) {
      middlePanActiveRef.current = false;
      return;
    }
    const isPanelMiddleTarget = (target: EventTarget | null) =>
      target instanceof Node && viewportEl.contains(target) && !isEditableTarget(target);
    const onWindowMouseUp = (event: MouseEvent) => {
      if (event.button !== 1) return;
      if (middlePanActiveRef.current || isPanelMiddleTarget(event.target)) {
        event.preventDefault();
        middlePanActiveRef.current = false;
      }
    };
    const onWindowAuxClick = (event: MouseEvent) => {
      if (event.button !== 1) return;
      if (middlePanActiveRef.current || isPanelMiddleTarget(event.target)) {
        event.preventDefault();
      }
    };
    const onWindowBlur = () => {
      middlePanActiveRef.current = false;
    };

    window.addEventListener("mouseup", onWindowMouseUp, true);
    window.addEventListener("auxclick", onWindowAuxClick, true);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("mouseup", onWindowMouseUp, true);
      window.removeEventListener("auxclick", onWindowAuxClick, true);
      window.removeEventListener("blur", onWindowBlur);
      middlePanActiveRef.current = false;
    };
  }, [visible, viewportEl]);

  // Reconcile browser-local unread watermark whenever snapshot loads or panel becomes visible.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- advances browser-local tab seen watermark with live tree sequence and tab visibility
  useEffect(() => {
    if (snapshot === null) return;
    setSeenState((prev) =>
      reconcileTreeChatSeenState(prev, threadRef.threadId, snapshot.latestSeq, visible),
    );
  }, [snapshot, threadRef.threadId, visible, setSeenState]);

  // Attach native non-passive wheel listener so wheel and Ctrl/Cmd+wheel zoom the canvas around
  // the cursor while scrollable card descendants keep native scroll.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches native non-passive wheel and beforematch listeners to zoom canvas and reveal Ctrl+F matches
  useEffect(() => {
    const viewport = viewportEl;
    if (!viewport) return;

    const flushWheelDom = () => {
      const rafId = liveCameraRafRef.current;
      if (rafId !== null) {
        liveCameraRafRef.current = null;
        window.cancelAnimationFrame(rafId);
      }
      const current = cameraRef.current;
      applyStageTransform(stageRef.current, current, {
        composited: isActiveCameraGesture(
          panRef.current,
          pinchRef.current,
          wheelCommitTimerRef.current,
        ),
        animatePan: false,
      });
      stableSyncZoomSurfaceDom(current, null);
      onLiveCameraApplied(current);
    };

    const onWheel = (event: WheelEvent) => {
      if (!Number.isFinite(event.deltaX) || !Number.isFinite(event.deltaY)) return;
      const rect = viewport.getBoundingClientRect();
      const modeScale =
        event.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? 16
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? Math.max(1, rect.height)
            : 1;
      const deltaX = event.deltaX * modeScale;
      const deltaY = event.deltaY * modeScale;
      if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)) return;

      const isExplicitZoom = event.ctrlKey || event.metaKey;
      if (!isExplicitZoom && canDescendantConsumeWheel(event.target, viewport, deltaX, deltaY)) {
        return;
      }

      event.preventDefault();
      if (panRef.current?.moved === true || pinchRef.current !== null) return;
      const prev =
        wheelCommitTimerRef.current === null
          ? (readTransitionCamera(stageRef.current) ?? cameraRef.current)
          : cameraRef.current;
      let next: TreeChatCameraState | null = null;
      if (!isExplicitZoom && Math.abs(deltaX) > 0 && Math.abs(deltaX) > Math.abs(deltaY) * 1.5) {
        const nextX = Math.round(prev.x - deltaX);
        if (!Number.isFinite(nextX) || nextX === prev.x) return;
        next = { ...prev, x: nextX };
      } else {
        if (deltaY === 0) return;
        const cursorX = event.clientX - rect.left;
        const cursorY = event.clientY - rect.top;
        const factor = Math.exp(-deltaY * WHEEL_ZOOM_SENSITIVITY);
        if (!Number.isFinite(factor)) return;
        const nextZoom = clampZoom(prev.zoom * factor, getMinZoom());
        if (nextZoom === prev.zoom) return;
        const worldX = (cursorX - prev.x) / prev.zoom;
        const worldY = (cursorY - prev.y) / prev.zoom;
        const nextX = Math.round(cursorX - worldX * nextZoom);
        const nextY = Math.round(cursorY - worldY * nextZoom);
        if (!Number.isFinite(nextX) || !Number.isFinite(nextY)) return;
        next = { zoom: nextZoom, x: nextX, y: nextY };
      }

      const wasWheelActive = wheelCommitTimerRef.current !== null;
      clearCardAnchor();
      richTooltipRef.current?.hide();
      handleCloseContextMenu();
      if (hoveredZoomNodeIdRef.current !== null) {
        hoveredZoomNodeIdRef.current = null;
        setHoveredZoomPreview(null);
      }
      if (next.zoom < TREE_CHAT_READ_ZOOM && prev.zoom >= TREE_CHAT_READ_ZOOM) {
        stableCollapseForZoomOut();
      }
      cameraInteractionVersionRef.current += 1;
      cameraRef.current = next;
      syncViewportCameraDataset(viewport, next);
      updateTreeChatViewCamera(activeScopeRef.current, next);
      const prevTimerId = wheelCommitTimerRef.current;
      if (prevTimerId !== null) {
        window.clearTimeout(prevTimerId);
      }
      wheelCommitTimerRef.current = window.setTimeout(() => {
        wheelCommitTimerRef.current = null;
        flushWheelDom();
        const committed = cameraRef.current;
        setAnimateCamera(false);
        setCamera((cur) =>
          cur.x === committed.x && cur.y === committed.y && cur.zoom === committed.zoom
            ? cur
            : committed,
        );
      }, WHEEL_COMMIT_DELAY_MS);
      if (!wasWheelActive) {
        applyStageTransform(stageRef.current, prev, { composited: true, animatePan: false });
        onGestureStart();
        viewport.dispatchEvent(new CustomEvent("tree-chat-camera-move"));
        if (pendingFocusStateRef.current.userFocus) {
          setPendingUserFocusId(null);
        }
        if (pendingFocusStateRef.current.focusReveal) {
          setPendingReveal(null);
        }
      }
      if (liveCameraRafRef.current === null) {
        liveCameraRafRef.current = window.requestAnimationFrame(() => {
          liveCameraRafRef.current = null;
          flushWheelDom();
        });
      }
    };

    const onSelectStart = (event: Event) => {
      if (panRef.current !== null || pinchRef.current !== null || spaceHeldRef.current) {
        event.preventDefault();
      }
    };

    const onBeforeMatch = (event: Event) => {
      const target = event.target;
      const card =
        target instanceof HTMLElement
          ? target.closest<HTMLElement>('[data-slot="tree-chat-card"]')
          : null;
      const rawNodeId = card?.dataset.nodeId;
      if (!rawNodeId) return;
      const nodeId = rawNodeId as TreeNodeId;
      const matchTarget = pinFindRevealedCard(nodeId);
      if (matchTarget === null) return;
      const { placed, viewportWidth, viewportHeight } = matchTarget;
      const baseCam = cameraRef.current;
      const targetZoom = baseCam.zoom < TREE_CHAT_READ_ZOOM ? 1 : baseCam.zoom;
      const cam: TreeChatCameraState =
        targetZoom === baseCam.zoom
          ? baseCam
          : {
              zoom: targetZoom,
              x: Math.round(viewportWidth / 2 - (placed.x + placed.width / 2) * targetZoom),
              y: Math.round(viewportHeight * 0.25 - placed.y * targetZoom),
            };
      const left = placed.x * cam.zoom + cam.x;
      const right = (placed.x + placed.width) * cam.zoom + cam.x;
      const top = placed.y * cam.zoom + cam.y;
      const bottom = (placed.y + placed.height) * cam.zoom + cam.y;
      const { dx, dy } = computeRevealPanDelta(
        {
          left,
          right,
          top,
          bottom,
          width: right - left,
          height: bottom - top,
        },
        {
          left: 0,
          right: viewportWidth,
          top: 0,
          bottom: viewportHeight,
          width: viewportWidth,
          height: viewportHeight,
        },
        20,
        VIEWPORT_BOTTOM_CLEARANCE,
      );
      if (dx !== 0 || dy !== 0 || targetZoom !== baseCam.zoom) {
        const prevTimerId = wheelCommitTimerRef.current;
        if (prevTimerId !== null) {
          wheelCommitTimerRef.current = null;
          window.clearTimeout(prevTimerId);
        }
        const next: TreeChatCameraState = {
          ...cam,
          x: Math.round(cam.x + dx),
          y: Math.round(cam.y + dy),
        };
        cameraRef.current = next;
        syncViewportCameraDataset(viewport, next);
        updateTreeChatViewCamera(activeScopeRef.current, next);
        setAnimateCamera(true);
        setCamera(next);
      }
    };

    viewport.addEventListener("wheel", onWheel, { passive: false });
    viewport.addEventListener("selectstart", onSelectStart);
    viewport.addEventListener("beforematch", onBeforeMatch);
    return () => {
      viewport.removeEventListener("wheel", onWheel);
      viewport.removeEventListener("selectstart", onSelectStart);
      viewport.removeEventListener("beforematch", onBeforeMatch);
    };
  }, [
    viewportEl,
    onLiveCameraApplied,
    onGestureStart,
    pinFindRevealedCard,
    getMinZoom,
    clearCardAnchor,
    stableSyncZoomSurfaceDom,
    stableCollapseForZoomOut,
    handleCloseContextMenu,
  ]);

  if (status === "unknown") return null;
  if (!enabled) return null;

  const latestCompactionMs = latestCompactionTimestampMs(compactions);

  // Reconcile per-node client state when cards are deleted or all cards are removed.
  if (snapshot !== null) {
    if (focusedNodeId !== null && !layout.nodeById.has(focusedNodeId)) {
      setFocusedNodeId(null);
    }
    if (pendingReveal !== null && !layout.nodeById.has(pendingReveal.nodeId)) {
      setPendingReveal(null);
    }
    const nextComposers = pruneRecordKeys(composerByNodeId, layout.nodeById);
    if (nextComposers !== composerByNodeId) {
      setComposerByNodeId(nextComposers);
    }
    const nextDrafts = pruneRecordKeys(draftByNodeId, layout.nodeById);
    if (nextDrafts !== draftByNodeId) {
      setDraftByNodeId(nextDrafts);
    }
    const nextHeights = pruneRecordKeys(heightsById, layout.nodeById);
    if (nextHeights !== heightsById) {
      setHeightsById(nextHeights);
    }
    const nextSessionUnseen = pruneSetIds(sessionUnseenIds, layout.nodeById);
    if (nextSessionUnseen !== sessionUnseenIds) {
      setSessionUnseenIds(nextSessionUnseen);
    }
    const nextOffscreenUnseen = pruneSetIds(offscreenUnseenIds, layout.nodeById);
    if (nextOffscreenUnseen !== offscreenUnseenIds) {
      setOffscreenUnseenIds(nextOffscreenUnseen);
    }
    if (contextMenuTarget?.kind === "card" && !layout.nodeById.has(contextMenuTarget.nodeId)) {
      setContextMenuTarget(null);
    }
    if (visibleNodes.length === 0) {
      if (framedCardWidth !== null) {
        setFramedCardWidth(null);
      }
      if (rootComposerOpen) {
        setRootComposerOpen(false);
      }
      if (contextMenuTarget !== null) {
        setContextMenuTarget(null);
      }
    }
  }

  // A responsive width change can move every card outside the saved camera.
  if (
    snapshot !== null &&
    layout.nodes.length > 0 &&
    framedCardWidth !== cardWidth &&
    viewportSize.width > 0 &&
    viewportSize.height > 0
  ) {
    setFramedCardWidth(cardWidth);
    const stillVisible =
      framedCardWidth !== null &&
      layout.nodes.some((placed) =>
        isTreeCardVisibleInViewport({
          ...placed,
          cameraX: camera.x,
          cameraY: camera.y,
          zoom: camera.zoom,
          viewportWidth: viewportSize.width,
          viewportHeight: viewportSize.height,
        }),
      );
    if (!stillVisible) {
      setAnimateCamera(false);
      setCamera(computeCenteredCamera(layout, viewportSize.width));
    }
  }

  // Record initial or newly added/updated visible nodes so newly spawned cards glide from their
  // parent, off-screen assistant replies flag the off-screen unread dot, and in-place agent updates
  // (TLDR / Refresh) re-light the card's unread dot without altering done state.
  if (snapshot !== null) {
    if (knownNodes.scopeKey !== threadScopeKey) {
      const initialSeqs = new Map<TreeNodeId, number>();
      for (const placed of layout.nodes) {
        initialSeqs.set(placed.node.id, getTreeNodeUpdatedSeq(placed.node));
      }
      setKnownNodes({
        scopeKey: threadScopeKey,
        updatedSeqById: initialSeqs,
        spawnOrigins: new Map(),
      });
    } else {
      const addedNodes = layout.nodes.filter(
        (placed) => !knownNodes.updatedSeqById.has(placed.node.id),
      );
      const refreshedInPlaceNodes = layout.nodes.filter((placed) => {
        const prevUpdatedSeq = knownNodes.updatedSeqById.get(placed.node.id);
        if (prevUpdatedSeq === undefined) return false;
        const currentUpdatedSeq = getTreeNodeUpdatedSeq(placed.node);
        return currentUpdatedSeq > prevUpdatedSeq && currentUpdatedSeq > placed.node.seq;
      });
      let hasRemoved = false;
      for (const id of knownNodes.updatedSeqById.keys()) {
        if (!layout.nodeById.has(id)) {
          hasRemoved = true;
          break;
        }
      }
      if (addedNodes.length > 0 || refreshedInPlaceNodes.length > 0 || hasRemoved) {
        const nextUpdatedSeqs = new Map<TreeNodeId, number>();
        for (const placed of layout.nodes) {
          nextUpdatedSeqs.set(placed.node.id, getTreeNodeUpdatedSeq(placed.node));
        }
        const nextOrigins = new Map<TreeNodeId, { readonly x: number; readonly y: number }>();
        for (const [id, origin] of knownNodes.spawnOrigins) {
          if (layout.nodeById.has(id)) {
            nextOrigins.set(id, origin);
          }
        }
        const newlyOffscreen: Array<TreeNodeId> = [];
        const newlySessionUnseen: Array<TreeNodeId> = [];
        for (const placed of addedNodes) {
          const parentLayout =
            placed.primaryParentId === null
              ? undefined
              : layout.nodeById.get(placed.primaryParentId);
          if (parentLayout !== undefined) {
            nextOrigins.set(placed.node.id, {
              x: parentLayout.x,
              y: parentLayout.y + Math.round(parentLayout.height * 0.45),
            });
          }
          if (
            placed.node.role === "assistant" &&
            visible &&
            viewportSize.width > 0 &&
            viewportSize.height > 0
          ) {
            const inside = isTreeCardVisibleInViewport({
              x: placed.x,
              y: placed.y,
              width: placed.width,
              height: placed.height,
              cameraX: camera.x,
              cameraY: camera.y,
              zoom: camera.zoom,
              viewportWidth: viewportSize.width,
              viewportHeight: viewportSize.height,
            });
            if (!inside) {
              newlyOffscreen.push(placed.node.id);
              newlySessionUnseen.push(placed.node.id);
            }
          }
        }
        for (const placed of refreshedInPlaceNodes) {
          newlySessionUnseen.push(placed.node.id);
          if (visible && viewportSize.width > 0 && viewportSize.height > 0) {
            const inside = isTreeCardVisibleInViewport({
              x: placed.x,
              y: placed.y,
              width: placed.width,
              height: placed.height,
              cameraX: camera.x,
              cameraY: camera.y,
              zoom: camera.zoom,
              viewportWidth: viewportSize.width,
              viewportHeight: viewportSize.height,
            });
            if (!inside) {
              newlyOffscreen.push(placed.node.id);
            }
          }
        }
        setKnownNodes({
          scopeKey: threadScopeKey,
          updatedSeqById: nextUpdatedSeqs,
          spawnOrigins: nextOrigins,
        });
        if (newlyOffscreen.length > 0) {
          setOffscreenUnseenIds((prev) =>
            addIdsToSet(pruneSetIds(prev, layout.nodeById), newlyOffscreen),
          );
        }
        if (newlySessionUnseen.length > 0) {
          setSessionUnseenIds((prev) =>
            addIdsToSet(pruneSetIds(prev, layout.nodeById), newlySessionUnseen),
          );
        }
      }
    }
  }

  // Prune tracked off-screen unread IDs only once their cards enter the visible viewport.
  if (offscreenUnseenIds.size > 0 && visible && viewportSize.width > 0 && viewportSize.height > 0) {
    let changed = false;
    const remaining = new Set<TreeNodeId>();
    for (const id of offscreenUnseenIds) {
      const placed = layout.nodeById.get(id);
      if (placed === undefined) {
        changed = true;
        continue;
      }
      const inside = isTreeCardVisibleInViewport({
        x: placed.x,
        y: placed.y,
        width: placed.width,
        height: placed.height,
        cameraX: camera.x,
        cameraY: camera.y,
        zoom: camera.zoom,
        viewportWidth: viewportSize.width,
        viewportHeight: viewportSize.height,
      });
      if (inside) {
        changed = true;
      } else {
        remaining.add(id);
      }
    }
    if (changed) {
      setOffscreenUnseenIds(remaining);
    }
  }

  // Gently pan to a newly posted user card if it lands outside the visible viewport.
  if (pendingUserFocusId !== null && viewportSize.width > 0 && viewportSize.height > 0) {
    const placed = layout.nodeById.get(pendingUserFocusId);
    if (placed !== undefined) {
      setPendingUserFocusId(null);
      const left = placed.x * camera.zoom + camera.x;
      const right = (placed.x + placed.width) * camera.zoom + camera.x;
      const top = placed.y * camera.zoom + camera.y;
      const bottom = (placed.y + placed.height) * camera.zoom + camera.y;

      let dx = 0;
      let dy = 0;
      if (left < VIEWPORT_MARGIN) dx = VIEWPORT_MARGIN - left;
      else if (right > viewportSize.width - VIEWPORT_MARGIN) {
        dx = viewportSize.width - VIEWPORT_MARGIN - right;
      }

      if (top < VIEWPORT_MARGIN) dy = VIEWPORT_MARGIN - top;
      else if (bottom > viewportSize.height - VIEWPORT_BOTTOM_CLEARANCE) {
        dy = viewportSize.height - VIEWPORT_BOTTOM_CLEARANCE - bottom;
      }

      if (dx !== 0 || dy !== 0) {
        setAnimateCamera(true);
        setCamera({
          ...camera,
          x: Math.round(camera.x + dx),
          y: Math.round(camera.y + dy),
        });
      }
    }
  }

  // Snapshot unread assistant card IDs into session highlight set before the effect advances the
  // persistent tab watermark so per-card avatar dots remain visible on open until focused.
  const persistentUnseenIds = getUnseenAssistantNodeIds(
    seenState,
    threadRef.threadId,
    visibleNodes,
  );
  if (visible && persistentUnseenIds.size > 0) {
    const nextSessionUnseen = addIdsToSet(sessionUnseenIds, persistentUnseenIds);
    if (nextSessionUnseen !== sessionUnseenIds) {
      setSessionUnseenIds(nextSessionUnseen);
    }
  }

  const bindViewportRef = (node: HTMLDivElement | null) => {
    viewportRef.current = node;
    setViewportEl(node);
  };

  const closeRootComposerAndBlur = () => {
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      (active.closest('[data-slot="tree-chat-root-composer"]') !== null ||
        active.closest('[data-slot="tree-chat-empty"]') !== null)
    ) {
      focusSinkRef.current?.focus({ preventScroll: true });
    }
    setRootDraft(readTreeChatViewState(threadScopeKey).rootDraft);
    setRootComposerOpen(false);
  };

  const handleRootDraftChange = (nextDraft: string) => {
    updateTreeChatViewRootDraft(threadScopeKey, nextDraft);
  };

  const handleSubmitRoot = async (voice?: TreeChatVoiceAttachment): Promise<boolean> => {
    const trimmed = rootDraft.trim();
    if ((trimmed.length === 0 && voice === undefined) || rootSubmitting) return false;
    setRootSubmitting(true);
    const succeeded = await stableHandleSubmitNode({
      parentIds: [],
      text: trimmed,
      quote: null,
      ...(voice === undefined ? {} : { voice }),
    });
    setRootSubmitting(false);
    if (succeeded) {
      handleRootDraftChange("");
      setRootDraft("");
      closeRootComposerAndBlur();
    }
    return succeeded;
  };

  const handleRootKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposingKeyEvent(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeRootComposerAndBlur();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !isCoarsePointerDevice()) {
      event.preventDefault();
      void handleSubmitRoot();
    }
  };

  const clearZoomHover = () => {
    if (hoveredZoomNodeIdRef.current !== null) {
      hoveredZoomNodeIdRef.current = null;
      setHoveredZoomPreview(null);
      if (viewportRef.current) {
        viewportRef.current.style.cursor = "";
      }
      if (cameraRef.current.zoom < TREE_CHAT_READ_ZOOM) {
        stableSyncZoomSurfaceDom(cameraRef.current, null);
      }
    }
  };

  const handleRecenter = () => {
    if (layout.nodes.length === 0 || viewportSize.width <= 0) return;
    if (wheelCommitTimerRef.current !== null) {
      window.clearTimeout(wheelCommitTimerRef.current);
      wheelCommitTimerRef.current = null;
    }
    if (liveCameraRafRef.current !== null) {
      cancelAnimationFrame(liveCameraRafRef.current);
      liveCameraRafRef.current = null;
    }
    clearCardAnchor();
    clearZoomHover();
    cameraInteractionVersionRef.current += 1;
    setPendingUserFocusId(null);
    setPendingReveal(null);
    setAnimateCamera(true);
    setCamera(computeCenteredCamera(layout, viewportSize.width));
  };

  const handleFitAll = () => {
    if (layout.nodes.length === 0 || viewportSize.width <= 0 || viewportSize.height <= 0) return;
    if (wheelCommitTimerRef.current !== null) {
      window.clearTimeout(wheelCommitTimerRef.current);
      wheelCommitTimerRef.current = null;
    }
    if (liveCameraRafRef.current !== null) {
      cancelAnimationFrame(liveCameraRafRef.current);
      liveCameraRafRef.current = null;
    }
    clearCardAnchor();
    clearZoomHover();
    cameraInteractionVersionRef.current += 1;
    setPendingUserFocusId(null);
    setPendingReveal(null);
    const nextCamera = computeFitAllCamera(layout, viewportSize.width, viewportSize.height);
    if (nextCamera.zoom < TREE_CHAT_READ_ZOOM) {
      stableCollapseForZoomOut();
    }
    setAnimateCamera(true);
    setCamera(nextCamera);
  };

  const zoomAroundViewportCenter = (resolveTargetZoom: (currentZoom: number) => number) => {
    const hadPendingWheelCommit = wheelCommitTimerRef.current !== null;
    if (wheelCommitTimerRef.current !== null) {
      window.clearTimeout(wheelCommitTimerRef.current);
      wheelCommitTimerRef.current = null;
    }
    if (liveCameraRafRef.current !== null) {
      cancelAnimationFrame(liveCameraRafRef.current);
      liveCameraRafRef.current = null;
    }
    const centerX = viewportSize.width > 0 ? viewportSize.width / 2 : 0;
    const centerY = viewportSize.height > 0 ? viewportSize.height / 2 : 0;
    clearCardAnchor();
    clearZoomHover();
    cameraInteractionVersionRef.current += 1;
    setPendingUserFocusId(null);
    setPendingReveal(null);
    setAnimateCamera(true);
    const prev = cameraRef.current;
    const nextZoom = clampZoom(resolveTargetZoom(prev.zoom), minZoom);
    if (Math.abs(nextZoom - prev.zoom) < 0.001) {
      if (hadPendingWheelCommit) {
        applyStageTransform(stageRef.current, prev, { composited: false, animatePan: false });
        setCamera(prev);
      }
      return;
    }
    const worldX = (centerX - prev.x) / prev.zoom;
    const worldY = (centerY - prev.y) / prev.zoom;
    const next: TreeChatCameraState = {
      zoom: nextZoom,
      x: Math.round(centerX - worldX * nextZoom),
      y: Math.round(centerY - worldY * nextZoom),
    };
    if (nextZoom < TREE_CHAT_READ_ZOOM) {
      stableCollapseForZoomOut();
    }
    cameraRef.current = next;
    setCamera(next);
  };

  const handleZoomOut = () => {
    zoomAroundViewportCenter((currentZoom) => stepZoom(currentZoom, "out", minZoom));
  };

  const handleZoomIn = () => {
    zoomAroundViewportCenter((currentZoom) => stepZoom(currentZoom, "in", minZoom));
  };

  const handleZoomReset = () => {
    zoomAroundViewportCenter(() => 1);
  };

  const flushLiveCameraDom = () => {
    const rafId = liveCameraRafRef.current;
    if (rafId !== null) {
      liveCameraRafRef.current = null;
      window.cancelAnimationFrame(rafId);
    }
    const current = cameraRef.current;
    applyStageTransform(stageRef.current, current, {
      composited: isActiveCameraGesture(
        panRef.current,
        pinchRef.current,
        wheelCommitTimerRef.current,
      ),
      animatePan: false,
    });
    stableSyncZoomSurfaceDom(current, null);
    onLiveCameraApplied(current);
  };

  const scheduleLiveCamera = (next: TreeChatCameraState) => {
    cameraRef.current = next;
    if (liveCameraRafRef.current === null) {
      liveCameraRafRef.current = window.requestAnimationFrame(() => {
        liveCameraRafRef.current = null;
        flushLiveCameraDom();
      });
    }
  };

  const commitLiveCamera = () => {
    const timerId = wheelCommitTimerRef.current;
    if (timerId !== null) {
      wheelCommitTimerRef.current = null;
      window.clearTimeout(timerId);
    }
    flushLiveCameraDom();
    const next = cameraRef.current;
    syncViewportCameraDataset(viewportRef.current, next);
    updateTreeChatViewCamera(activeScopeRef.current, next);
    setAnimateCamera(false);
    setCamera((prev) =>
      prev.x === next.x && prev.y === next.y && prev.zoom === next.zoom ? prev : next,
    );
  };

  const anchorPinchFromPointers = () => {
    const viewport = viewportRef.current;
    if (!viewport || pointersRef.current.size < 2) {
      pinchRef.current = null;
      return;
    }
    const entries = [...pointersRef.current.entries()];
    const firstEntry = entries[0];
    const secondEntry = entries[1];
    if (!firstEntry || !secondEntry) {
      pinchRef.current = null;
      return;
    }
    const [firstId, first] = firstEntry;
    const [secondId, second] = secondEntry;
    const rect = viewport.getBoundingClientRect();
    const midX = (first.x + second.x) / 2 - rect.left;
    const midY = (first.y + second.y) / 2 - rect.top;
    const current = cameraRef.current;
    pinchRef.current = {
      pointerIds: [firstId, secondId],
      startDistance: Math.max(1, Math.hypot(second.x - first.x, second.y - first.y)),
      startZoom: current.zoom,
      anchorWorldX: (midX - current.x) / current.zoom,
      anchorWorldY: (midY - current.y) / current.zoom,
    };
    panRef.current = null;
    syncPanOverlayDom(viewportRef.current, panOverlayRef.current, false, spaceHeldRef.current);
  };

  const handleCanvasPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const isMiddleMouse = event.pointerType === "mouse" && event.button === 1;
    const isSpaceLeftDrag =
      event.pointerType === "mouse" && event.button === 0 && spaceHeldRef.current;
    const isPrimaryMouse = event.pointerType === "mouse" && event.button === 0;
    if (event.pointerType === "mouse" && !isPrimaryMouse && !isMiddleMouse) return;

    const isZoomedOut = cameraRef.current.zoom < TREE_CHAT_READ_ZOOM;
    // Keep plain mouse drags inside cards available for text selection in readable view, while
    // zoomed-out view, middle-mouse, Space+drag, and touch/pen gestures pan freely from anywhere.
    if (
      !isZoomedOut &&
      event.pointerType === "mouse" &&
      !isMiddleMouse &&
      !isSpaceLeftDrag &&
      event.target instanceof Element &&
      event.target.closest('[data-slot="tree-chat-card"]') !== null
    ) {
      return;
    }
    clearZoomHover();
    if (isMiddleMouse) {
      middlePanActiveRef.current = true;
      window.getSelection()?.removeAllRanges();
    } else if (isSpaceLeftDrag) {
      event.preventDefault();
      window.getSelection()?.removeAllRanges();
    }
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    trySetPointerCapture(event.currentTarget, event.pointerId);

    if (pointersRef.current.size === 2) {
      if (wheelCommitTimerRef.current !== null) {
        window.clearTimeout(wheelCommitTimerRef.current);
        wheelCommitTimerRef.current = null;
      }
      cameraRef.current = readTransitionCamera(stageRef.current) ?? cameraRef.current;
      onGestureStart();
      viewportRef.current?.dispatchEvent(new CustomEvent("tree-chat-camera-move"));
      cameraInteractionVersionRef.current += 1;
      setPendingUserFocusId(null);
      setPendingReveal(null);
      window.getSelection()?.removeAllRanges();
      anchorPinchFromPointers();
      if (pinchRef.current !== null) {
        applyStageTransform(stageRef.current, cameraRef.current, {
          composited: true,
          animatePan: false,
        });
      }
      return;
    }

    if (pointersRef.current.size === 1) {
      const current = cameraRef.current;
      panRef.current = {
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startCameraX: current.x,
        startCameraY: current.y,
        moved: false,
      };
    }
  };

  const handleCanvasPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (pointersRef.current.has(event.pointerId)) {
      pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    }

    const pinch = pinchRef.current;
    if (pinch !== null && pointersRef.current.size >= 2) {
      const first = pointersRef.current.get(pinch.pointerIds[0]);
      const second = pointersRef.current.get(pinch.pointerIds[1]);
      const viewport = viewportRef.current;
      if (first && second && viewport) {
        const rect = viewport.getBoundingClientRect();
        const distance = Math.max(1, Math.hypot(second.x - first.x, second.y - first.y));
        const nextZoom = clampZoom((pinch.startZoom * distance) / pinch.startDistance, minZoom);
        const midX = (first.x + second.x) / 2 - rect.left;
        const midY = (first.y + second.y) / 2 - rect.top;
        clearCardAnchor();
        if (nextZoom < TREE_CHAT_READ_ZOOM && cameraRef.current.zoom >= TREE_CHAT_READ_ZOOM) {
          stableCollapseForZoomOut();
        }
        scheduleLiveCamera({
          zoom: nextZoom,
          x: Math.round(midX - pinch.anchorWorldX * nextZoom),
          y: Math.round(midY - pinch.anchorWorldY * nextZoom),
        });
      }
      return;
    }

    const pan = panRef.current;
    if (pan === null || pan.pointerId !== event.pointerId) {
      if (
        event.pointerType !== "touch" &&
        event.buttons === 0 &&
        pointersRef.current.size === 0 &&
        wheelCommitTimerRef.current === null &&
        contextMenuTarget === null &&
        cameraRef.current.zoom < TREE_CHAT_READ_ZOOM
      ) {
        const viewport = viewportRef.current;
        if (viewport) {
          const rect = viewport.getBoundingClientRect();
          const localX = event.clientX - rect.left;
          const localY = event.clientY - rect.top;
          const hit = hitTestTreeLayoutNode(layout, cameraRef.current, localX, localY);
          const nextId = hit?.node.id ?? null;
          viewport.style.cursor = hit !== null ? "pointer" : "";
          if (nextId !== hoveredZoomNodeIdRef.current) {
            hoveredZoomNodeIdRef.current = nextId;
            stableSyncZoomSurfaceDom(cameraRef.current, nextId);
          }
          if (hit !== null) {
            setHoveredZoomPreview({ node: hit.node, localX, localY });
          } else if (hoveredZoomPreview !== null) {
            setHoveredZoomPreview(null);
          }
        }
      }
      return;
    }
    const dx = event.clientX - pan.startClientX;
    const dy = event.clientY - pan.startClientY;
    let activePan = pan;
    if (!activePan.moved && Math.hypot(dx, dy) >= 4) {
      lastEmptyTapRef.current = null;
      clearCardAnchor();
      clearZoomHover();
      richTooltipRef.current?.hide();
      if (wheelCommitTimerRef.current !== null) {
        window.clearTimeout(wheelCommitTimerRef.current);
        wheelCommitTimerRef.current = null;
      }
      const current = readTransitionCamera(stageRef.current) ?? cameraRef.current;
      cameraRef.current = current;
      activePan = {
        ...activePan,
        startCameraX: current.x,
        startCameraY: current.y,
        moved: true,
      };
      panRef.current = activePan;
      applyStageTransform(stageRef.current, current, { composited: true, animatePan: false });
      onGestureStart();
      viewportRef.current?.dispatchEvent(new CustomEvent("tree-chat-camera-move"));
      cameraInteractionVersionRef.current += 1;
      setPendingUserFocusId(null);
      setPendingReveal(null);
      window.getSelection()?.removeAllRanges();
      syncPanOverlayDom(viewportRef.current, panOverlayRef.current, true, spaceHeldRef.current);
    }
    if (activePan.moved) {
      scheduleLiveCamera({
        zoom: cameraRef.current.zoom,
        x: Math.round(activePan.startCameraX + dx),
        y: Math.round(activePan.startCameraY + dy),
      });
    }
  };

  const handleCanvasPointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    const hadPointer = pointersRef.current.delete(event.pointerId);
    tryReleasePointerCapture(event.currentTarget, event.pointerId);

    const activePinch = pinchRef.current;
    if (activePinch !== null) {
      if (pointersRef.current.size >= 2) {
        if (
          activePinch.pointerIds[0] === event.pointerId ||
          activePinch.pointerIds[1] === event.pointerId
        ) {
          anchorPinchFromPointers();
        }
        return;
      }
      pinchRef.current = null;
      if (pointersRef.current.size === 1) {
        const remaining = [...pointersRef.current.entries()][0];
        if (remaining) {
          const [remainingId, point] = remaining;
          const current = cameraRef.current;
          panRef.current = {
            pointerId: remainingId,
            startClientX: point.x,
            startClientY: point.y,
            startCameraX: current.x,
            startCameraY: current.y,
            moved: true,
          };
        }
      }
      syncPanOverlayDom(
        viewportRef.current,
        panOverlayRef.current,
        panRef.current?.moved === true,
        spaceHeldRef.current,
      );
      commitLiveCamera();
      return;
    }

    const pan = panRef.current;
    const wasDrag = pan?.pointerId === event.pointerId ? pan.moved : true;
    if (pan?.pointerId === event.pointerId) {
      panRef.current = null;
      syncPanOverlayDom(viewportRef.current, panOverlayRef.current, false, spaceHeldRef.current);
      if (wasDrag) {
        suppressClickUntilRef.current = performance.now() + 80;
        commitLiveCamera();
      }
    }
    if (hadPointer && !wasDrag && event.button !== 1) {
      const currentCam = cameraRef.current;
      if (currentCam.zoom < TREE_CHAT_READ_ZOOM) {
        const viewport = viewportRef.current;
        if (viewport) {
          const rect = viewport.getBoundingClientRect();
          const hit = hitTestTreeLayoutNode(
            layout,
            currentCam,
            event.clientX - rect.left,
            event.clientY - rect.top,
          );
          if (hit !== null) {
            clearZoomHover();
            const targetZoom =
              viewportSize.width >= cardWidth + 24
                ? 1
                : clampZoom((viewportSize.width - 24) / cardWidth, minZoom);
            const screenY = Math.min(
              viewportSize.height * 0.28,
              Math.max(34, (viewportSize.height - Math.min(hit.height, 360) * targetZoom) * 0.24),
            );
            const nextCam: TreeChatCameraState = {
              zoom: targetZoom,
              x: Math.round(viewportSize.width / 2 - (hit.x + hit.width / 2) * targetZoom),
              y: Math.round(screenY - hit.y * targetZoom),
            };
            clearCardAnchor();
            cameraInteractionVersionRef.current += 1;
            setPendingUserFocusId(null);
            setPendingReveal(null);
            setFocusedNodeId(hit.node.id);
            setSessionUnseenIds((prev) => {
              if (!prev.has(hit.node.id)) return prev;
              const next = new Set(prev);
              next.delete(hit.node.id);
              return next;
            });
            setOffscreenUnseenIds((prev) => {
              if (!prev.has(hit.node.id)) return prev;
              const next = new Set(prev);
              next.delete(hit.node.id);
              return next;
            });
            cameraRef.current = nextCam;
            setAnimateCamera(true);
            setCamera(nextCam);
            return;
          }
        }
        closeRootComposerAndBlur();
        return;
      }

      const selection = window.getSelection();
      if (!selection || selection.isCollapsed) {
        const now = performance.now();
        const prevTap = lastEmptyTapRef.current;
        const isDoubleTap =
          prevTap !== null &&
          now - prevTap.time < EMPTY_DOUBLE_TAP_MS &&
          Math.hypot(event.clientX - prevTap.x, event.clientY - prevTap.y) <
            EMPTY_DOUBLE_TAP_DISTANCE;
        if (isDoubleTap && focusedNodeId !== null) {
          lastEmptyTapRef.current = null;
          collapseFocusedCard();
          closeRootComposerAndBlur();
        } else {
          // Single click on empty canvas closes transient composers but preserves the focused card's
          // expansion and bottom icon bar.
          lastEmptyTapRef.current = { x: event.clientX, y: event.clientY, time: now };
          if (Object.keys(composerByNodeId).length > 0) {
            setComposerByNodeId({});
          }
          closeRootComposerAndBlur();
        }
      }
    }
  };

  const handleCanvasContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    const viewport = viewportRef.current;
    if (
      isEditableTarget(event.target) ||
      visibleNodes.length === 0 ||
      !viewport ||
      (event.target instanceof Element &&
        event.target.closest(
          '[data-slot="tree-chat-controls"], [data-slot="tree-chat-root-composer"], [data-slot="tree-chat-lightbox"]',
        ) !== null)
    ) {
      return;
    }
    event.preventDefault();
    clearZoomHover();
    richTooltipRef.current?.hide();
    const rect = viewport.getBoundingClientRect();
    const localX = event.clientX - rect.left;
    const localY = event.clientY - rect.top;
    let hitNodeId: TreeNodeId | null = null;
    if (cameraRef.current.zoom < TREE_CHAT_READ_ZOOM) {
      hitNodeId = hitTestTreeLayoutNode(layout, cameraRef.current, localX, localY)?.node.id ?? null;
    } else if (event.target instanceof Element) {
      const rawId = event.target.closest<HTMLElement>('[data-slot="tree-chat-card"]')?.dataset
        .nodeId;
      if (rawId && layout.nodeById.has(rawId as TreeNodeId)) hitNodeId = rawId as TreeNodeId;
    }
    setContextMenuTarget(
      hitNodeId
        ? { kind: "card", nodeId: hitNodeId, localX, localY }
        : { kind: "canvas", localX, localY },
    );
  };

  const handlePanelKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape") return;
    if (isEditableTarget(event.target)) return;
    if (contextMenuTarget !== null) {
      event.preventDefault();
      setContextMenuTarget(null);
      return;
    }
    if (rootComposerOpen) {
      event.preventDefault();
      closeRootComposerAndBlur();
      return;
    }
    if (Object.keys(composerByNodeId).length > 0) {
      event.preventDefault();
      setComposerByNodeId({});
      return;
    }
    if (focusedNodeId !== null) {
      event.preventDefault();
      collapseFocusedCard();
    }
  };

  const cameraKey = `${camera.x}:${camera.y}:${camera.zoom.toFixed(3)}`;
  const isLoading = snapshot === null && !subscriptionFailed;
  const offscreenUnseenDot =
    offscreenUnseenIds.size > 0 ||
    (visible &&
      hasOffscreenTreeNodes({
        nodeIds: pinnedUnreadIds,
        nodeById: layout.nodeById,
        cameraX: camera.x,
        cameraY: camera.y,
        zoom: camera.zoom,
        viewportWidth: viewportSize.width,
        viewportHeight: viewportSize.height,
      }));
  const zoomPercent = Math.round(camera.zoom * 100);
  const atMinZoom = camera.zoom <= minZoom + ZOOM_EPSILON;
  const atMaxZoom = camera.zoom >= MAX_ZOOM - ZOOM_EPSILON;
  const activeZoomPreview =
    hoveredZoomPreview !== null && camera.zoom < TREE_CHAT_READ_ZOOM ? hoveredZoomPreview : null;
  const zoomPreviewContent =
    activeZoomPreview !== null ? extractNodePreview(activeZoomPreview.node) : null;
  const zoomPreviewDone =
    activeZoomPreview !== null
      ? getTreeChatNodeDoneState(doneById, activeZoomPreview.node.id).done
      : false;

  const contextMenuNode =
    contextMenuTarget?.kind === "card"
      ? (layout.nodeById.get(contextMenuTarget.nodeId)?.node ?? null)
      : null;
  const contextMenuIsConsolidated =
    contextMenuNode !== null && isTreeNodeConsolidatedSummary(contextMenuNode);
  const contextMenuCanConsolidate =
    contextMenuNode !== null &&
    !contextMenuIsConsolidated &&
    collectExclusiveSubtreeIds(visibleNodes, contextMenuNode.id).length >= 2;
  const contextMenuSubtreeIds =
    contextMenuNode !== null ? collectSubtreeReachableIds(visibleNodes, contextMenuNode.id) : [];
  const contextMenuAllSubtreeDone =
    contextMenuSubtreeIds.length > 0 &&
    contextMenuSubtreeIds.every((id) => getTreeChatNodeDoneState(doneById, id).done);

  const stageContent = (
    <TreeChatRichInteractionContext
      value={{
        onShowTooltip: handleShowRichTooltip,
        onHideTooltip: handleHideRichTooltip,
        onPreviewImage: handlePreviewImage,
      }}
    >
      <TreeChatStageContent
        threadRef={threadRef}
        cwd={cwd}
        layout={layout}
        doneById={doneById}
        latestCompactionMs={latestCompactionMs}
        focusedNodeId={focusedNodeId}
        hideResolved={hideResolved}
        spawnOrigins={knownNodes.spawnOrigins}
        sessionUnseenIds={sessionUnseenIds}
        persistentUnseenIds={persistentUnseenIds}
        pinnedUnreadIds={pinnedUnreadIds}
        composerByNodeId={composerByNodeId}
        draftByNodeId={draftByNodeId}
        assistantAvatar={assistantAvatar}
        onFocus={stableHandleFocusNode}
        onOpenComposer={stableHandleOpenComposer}
        onClearQuote={stableHandleClearQuote}
        onDraftChange={stableHandleDraftChange}
        onCloseComposer={stableHandleCloseComposer}
        onSubmitReply={stableHandleSubmitNode}
        onSubmitEdit={stableHandleSubmitEdit}
        onToggleReaction={stableHandleToggleReaction}
        onToggleDone={stableHandleToggleDone}
        onHeightChange={stableHandleHeightChange}
      />
    </TreeChatRichInteractionContext>
  );

  return (
    <div
      ref={bindViewportRef}
      tabIndex={-1}
      data-workspace-focus-default=""
      aria-keyshortcuts="Space Shift+Space Escape"
      data-slot="tree-chat-panel"
      data-thread-id={threadRef.threadId}
      data-camera-x={camera.x}
      data-camera-y={camera.y}
      data-camera-zoom={camera.zoom.toFixed(2)}
      data-zoom-mode={
        camera.zoom < TREE_CHAT_READ_ZOOM && visibleNodes.length > 0 ? "overview" : "read"
      }
      className="relative flex min-h-0 flex-1 cursor-grab overflow-clip bg-accent/60 outline-none select-none touch-none dark:bg-background"
      onKeyDown={handlePanelKeyDown}
      onContextMenu={handleCanvasContextMenu}
      onPointerDownCapture={() => {
        suppressClickUntilRef.current = 0;
      }}
      onClickCapture={(event) => {
        if (performance.now() <= suppressClickUntilRef.current) {
          suppressClickUntilRef.current = 0;
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onMouseDown={(event) => {
        if (event.button === 1 && !isEditableTarget(event.target)) {
          event.preventDefault();
        }
      }}
      onAuxClick={(event) => {
        if (event.button === 1 && !isEditableTarget(event.target)) {
          event.preventDefault();
        }
      }}
      onPointerDown={handleCanvasPointerDown}
      onPointerMove={handleCanvasPointerMove}
      onPointerUp={handleCanvasPointerEnd}
      onPointerCancel={handleCanvasPointerEnd}
      onLostPointerCapture={handleCanvasPointerEnd}
      onPointerLeave={() => {
        clearZoomHover();
        richTooltipRef.current?.hide();
      }}
    >
      <div
        ref={focusSinkRef}
        data-slot="tree-chat-focus-sink"
        tabIndex={-1}
        className="pointer-events-none absolute top-0 left-0 size-0 outline-none"
      />
      {isLoading ? (
        <div data-slot="tree-chat-loading" className="m-auto text-sm text-muted-foreground">
          Loading Tree Chat...
        </div>
      ) : visibleNodes.length === 0 ? (
        <div
          data-slot="tree-chat-empty"
          className="m-auto flex w-full max-w-[380px] cursor-default flex-col gap-2 px-4 select-text"
          onPointerDown={(event) => event.stopPropagation()}
        >
          <div className="rounded-xl border border-border/80 bg-card p-3.5 shadow-sm dark:shadow-none">
            <textarea
              ref={rootTextareaRef}
              data-slot="tree-chat-root-input"
              rows={3}
              value={rootDraft}
              placeholder="Start a conversation..."
              onChange={(event) => {
                const nextValue = event.target.value;
                handleRootDraftChange(nextValue);
                setRootDraft(nextValue);
              }}
              onKeyDown={handleRootKeyDown}
              className={cn(TREE_CHAT_COMPOSER_TEXTAREA_CLASS, "min-h-[3lh]")}
            />
            <div className="mt-2 flex items-center justify-between gap-1.5">
              <TreeChatVoiceComposerControl
                environmentId={threadRef.environmentId}
                ownerKey={`tree-chat-root-empty:${threadRef.threadId}`}
                text={rootDraft}
                textareaRef={rootTextareaRef}
                onTextChange={(nextValue) => {
                  handleRootDraftChange(nextValue);
                  setRootDraft(nextValue);
                }}
                onSubmitVoice={handleSubmitRoot}
                disabled={rootSubmitting}
              />
              <Button
                type="button"
                size="sm"
                variant="default"
                data-slot="tree-chat-root-submit"
                disabled={rootSubmitting || rootDraft.trim().length === 0}
                onClick={() => void handleSubmitRoot()}
              >
                <SendHorizontal className="size-3.5" />
                <span>Send</span>
              </Button>
            </div>
          </div>
          {errorMessage !== null || subscriptionFailed ? (
            <p className="text-center text-sm text-destructive">
              {errorMessage ?? "Could not load Tree Chat."}
            </p>
          ) : null}
        </div>
      ) : (
        <>
          <div
            ref={stageRef}
            data-slot="tree-chat-stage"
            data-animate-pan={animateCamera ? "true" : "false"}
            style={{
              transform: formatStageTransform(camera, false),
              transformOrigin: "0 0",
            }}
            className="absolute top-0 left-0"
          >
            {stageContent}
          </div>

          <canvas
            ref={setZoomCanvasEl}
            data-slot="tree-chat-zoom-canvas"
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 hidden size-full"
          />

          {activeZoomPreview !== null && zoomPreviewContent !== null ? (
            <div
              data-slot="tree-chat-zoom-preview"
              role="tooltip"
              style={{
                left: `${Math.round(
                  Math.max(8, Math.min(activeZoomPreview.localX + 16, viewportSize.width - 288)),
                )}px`,
                top: `${Math.round(
                  activeZoomPreview.localY > viewportSize.height * 0.65
                    ? Math.max(8, activeZoomPreview.localY - 104)
                    : Math.min(
                        activeZoomPreview.localY + 12,
                        Math.max(8, viewportSize.height - 96),
                      ),
                )}px`,
              }}
              className="pointer-events-none absolute z-30 w-70 max-w-[calc(100%-16px)] rounded-xl border border-border/80 bg-popover px-3 py-2 text-xs leading-relaxed shadow-md dark:border-white/15 dark:shadow-xl dark:shadow-black/65"
            >
              {zoomPreviewContent.title.length > 0 ? (
                <div className="line-clamp-2 font-semibold text-foreground [overflow-wrap:anywhere]">
                  {zoomPreviewContent.title}
                </div>
              ) : null}
              {zoomPreviewContent.excerpt.length > 0 ? (
                <p className="mt-1 line-clamp-3 text-muted-foreground [overflow-wrap:anywhere]">
                  {zoomPreviewContent.excerpt}
                </p>
              ) : null}
              <div
                className={cn(
                  "mt-1 text-2xs font-medium",
                  zoomPreviewDone ? "text-muted-foreground" : "text-success",
                )}
              >
                {activeZoomPreview.node.role === "user" ? "You" : "Assistant"} ·{" "}
                {zoomPreviewDone ? "Done" : "Undone"}
              </div>
            </div>
          ) : null}

          <div
            ref={panOverlayRef}
            data-slot="tree-chat-pan-overlay"
            aria-hidden="true"
            className="absolute inset-0 z-10 hidden select-none"
          />

          <TreeChatSelectionToolbar
            viewport={viewportEl}
            visible={visible}
            zoom={camera.zoom}
            cameraKey={cameraKey}
            onQuoteReply={(nodeId, quote) =>
              stableHandleOpenComposer(nodeId, { kind: "reply", quote })
            }
          />

          <div
            className="pointer-events-none absolute right-3 bottom-3 z-20 flex items-center gap-2"
            onPointerDown={(event) => event.stopPropagation()}
          >
            {offscreenUnseenDot ? (
              <span
                data-slot="tree-chat-offscreen-unread"
                className="pointer-events-none inline-flex size-2.5 rounded-full bg-success shadow-xs"
              >
                <span className="sr-only">New tree reply</span>
              </span>
            ) : null}
            <div
              data-slot="tree-chat-controls"
              className="pointer-events-auto flex items-center gap-0.5 rounded-full border border-border/80 bg-popover p-1 shadow-md dark:border-white/15 dark:bg-background dark:shadow-xl dark:shadow-black/65"
            >
              <Button
                type="button"
                size="icon-sm-pill"
                variant={hideResolved ? "secondary" : "ghost-muted"}
                data-slot="tree-chat-hide-resolved-trigger"
                aria-pressed={hideResolved}
                aria-label={hideResolved ? "Show resolved cards" : "Dim resolved cards"}
                title={hideResolved ? "Show resolved cards" : "Dim resolved cards"}
                onClick={() => setHideResolved((prev) => !prev)}
              >
                {hideResolved ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
              </Button>
              <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-border/70" />
              <Button
                type="button"
                size="icon-sm-pill"
                variant="ghost-muted"
                data-slot="tree-chat-zoom-out-trigger"
                aria-label="Zoom out"
                title="Zoom out"
                disabled={atMinZoom}
                onClick={handleZoomOut}
              >
                <ZoomOut className="size-3.5" />
              </Button>
              <Button
                type="button"
                size="sm-pill"
                variant="ghost-muted"
                data-slot="tree-chat-zoom-reset-trigger"
                aria-label="Reset zoom to 100%"
                title="Reset zoom to 100%"
                onClick={handleZoomReset}
              >
                <span className="min-w-[3.5ch] text-center font-mono text-xs tabular-nums">
                  {zoomPercent}%
                </span>
              </Button>
              <Button
                type="button"
                size="icon-sm-pill"
                variant="ghost-muted"
                data-slot="tree-chat-zoom-in-trigger"
                aria-label="Zoom in"
                title="Zoom in"
                disabled={atMaxZoom}
                onClick={handleZoomIn}
              >
                <ZoomIn className="size-3.5" />
              </Button>
              <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-border/70" />
              <Button
                type="button"
                size="icon-sm-pill"
                variant="ghost-muted"
                data-slot="tree-chat-fit-all-trigger"
                aria-label="Fit all"
                title="Fit all"
                onClick={handleFitAll}
              >
                <Scan className="size-3.5" />
              </Button>
              <Button
                type="button"
                size="icon-sm-pill"
                variant="ghost-muted"
                data-slot="tree-chat-recenter-trigger"
                aria-label="Recenter tree"
                title="Recenter tree"
                onClick={handleRecenter}
              >
                <LocateFixed className="size-3.5" />
              </Button>
              <Button
                type="button"
                size="icon-sm-pill"
                variant="ghost-muted"
                data-slot="tree-chat-new-root-trigger"
                aria-label="New topic"
                title="New topic"
                onClick={() => {
                  if (rootComposerOpen) {
                    closeRootComposerAndBlur();
                  } else {
                    setRootDraft(readTreeChatViewState(threadScopeKey).rootDraft);
                    setRootComposerOpen(true);
                  }
                }}
              >
                <Plus className="size-4" />
              </Button>
            </div>
          </div>

          {rootComposerOpen ? (
            <TreeChatRootComposer
              threadRef={threadRef}
              visible={visible}
              initialDraft={readTreeChatViewState(threadScopeKey).rootDraft}
              onDraftChange={handleRootDraftChange}
              onClose={closeRootComposerAndBlur}
              onSubmit={(text, voice) =>
                stableHandleSubmitNode({
                  parentIds: [],
                  text,
                  quote: null,
                  ...(voice === undefined ? {} : { voice }),
                }).then((succeeded) => {
                  if (succeeded) {
                    setRootDraft("");
                  }
                  return succeeded;
                })
              }
            />
          ) : null}

          {errorMessage !== null ? (
            <p className="pointer-events-none absolute bottom-3 left-3 z-20 rounded-md border border-destructive/30 bg-popover/95 px-2.5 py-1 text-sm text-destructive shadow-xs">
              {errorMessage}
            </p>
          ) : null}
        </>
      )}
      <TreeChatContextMenu
        target={visible ? contextMenuTarget : null}
        node={contextMenuNode}
        isConsolidated={contextMenuIsConsolidated}
        canConsolidateSubtree={contextMenuCanConsolidate}
        subtreeCount={contextMenuSubtreeIds.length}
        allSubtreeDone={contextMenuAllSubtreeDone}
        hasVisibleCards={visibleNodes.length > 0}
        viewportWidth={viewportSize.width}
        viewportHeight={viewportSize.height}
        onClose={handleCloseContextMenu}
        onDispatchAction={handleDispatchAction}
        onExpandConsolidated={handleExpandConsolidated}
        onSetSubtreeDone={handleSetSubtreeDone}
        onCopyText={handleCopyCardText}
        onDeleteUserNode={handleDeleteUserNode}
      />
      <TreeChatRichTooltip ref={richTooltipRef} />
      <TreeChatImageLightbox image={visible ? lightboxImage : null} onClose={handleCloseLightbox} />
    </div>
  );
}
