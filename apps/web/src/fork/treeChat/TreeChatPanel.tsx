import "./treeChat.css";

import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef, TreeChatNode, TreeNodeId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { LocateFixed, Plus, SendHorizontal } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { Button } from "../../components/ui/button";
import { observeResize } from "../../lib/observeResize";
import { cn, randomUUID } from "../../lib/utils";
import {
  brandProviderInstanceEntries,
  deriveProviderInstanceEntries,
} from "../../providerInstances";
import { useQuietThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import {
  isImeComposingKeyEvent,
  TreeChatCard,
  type TreeCardComposerMode,
  type TreeChatAssistantAvatarInfo,
} from "./TreeChatCard";
import { clampTreeChatQuote, TreeChatSelectionToolbar } from "./TreeChatSelectionToolbar";
import { useTreeChatPanelStatus } from "./treeChatCapability";
import { postTreeChatUserNode, useTreeChatSnapshot } from "./treeChatState";
import {
  getUnseenAssistantNodeIds,
  isTreeCardVisibleInViewport,
  reconcileTreeChatSeenState,
  useTreeChatSeenState,
} from "./treeChatUnread";
import {
  readTreeChatViewState,
  type TreeChatCameraState,
  writeTreeChatViewState,
} from "./treeChatViewStore";
import { computeTreeLayout, TREE_CARD_WIDTH, type TreeLayoutResult } from "./treeLayout";

const MIN_ZOOM = 0.35;
const MAX_ZOOM = 1.85;
const VIEWPORT_MARGIN = 36;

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
  readonly ids: ReadonlySet<TreeNodeId>;
  readonly spawnOrigins: ReadonlyMap<TreeNodeId, { readonly x: number; readonly y: number }>;
}

const EMPTY_KNOWN_NODES: KnownNodesState = {
  scopeKey: null,
  ids: new Set(),
  spawnOrigins: new Map(),
};

function clampZoom(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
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

function computeCenteredCamera(
  layout: TreeLayoutResult,
  viewportWidth: number,
): TreeChatCameraState {
  const firstRoot =
    layout.nodes.find((placed) => placed.primaryParentId === null) ?? layout.nodes[0]!;
  const treeSpanWidth = Math.max(layout.bounds.width, TREE_CARD_WIDTH);
  const singleCardFit = (viewportWidth - 24) / TREE_CARD_WIDTH;
  const minReadableZoom =
    viewportWidth < 440 ? clampZoom(Math.min(0.92, Math.max(0.8, singleCardFit))) : 0.78;
  const fitTreeZoom = (viewportWidth - 32) / treeSpanWidth;
  const initialZoom = clampZoom(Math.min(1, Math.max(minReadableZoom, fitTreeZoom)));
  const fitsHorizontally = treeSpanWidth * initialZoom <= viewportWidth - 16;
  const focusCenterX = fitsHorizontally
    ? layout.bounds.minX + layout.bounds.width / 2
    : firstRoot.x + firstRoot.width / 2;
  const nextX = Math.round(viewportWidth / 2 - focusCenterX * initialZoom);
  const nextY = Math.round(24 - firstRoot.y * initialZoom);
  return { x: nextX, y: nextY, zoom: initialZoom };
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
  let el: Element | null = target instanceof Element ? target : null;
  while (el !== null && el !== boundary) {
    const style = window.getComputedStyle(el);
    const verticalScrollable =
      (style.overflowY === "auto" || style.overflowY === "scroll") &&
      el.scrollHeight > el.clientHeight + 1;
    if (verticalScrollable && Math.abs(deltaY) >= Math.abs(deltaX)) {
      const canScrollUp = deltaY < 0 && el.scrollTop > 0;
      const canScrollDown = deltaY > 0 && el.scrollTop + el.clientHeight < el.scrollHeight - 1;
      if (canScrollUp || canScrollDown || el.tagName === "TEXTAREA") {
        return true;
      }
    }
    const horizontalScrollable =
      (style.overflowX === "auto" || style.overflowX === "scroll") &&
      el.scrollWidth > el.clientWidth + 1;
    if (horizontalScrollable && Math.abs(deltaX) > 0) {
      const canScrollLeft = deltaX < 0 && el.scrollLeft > 0;
      const canScrollRight = deltaX > 0 && el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
      if (canScrollLeft || canScrollRight) {
        return true;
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

function useThreadAssistantAvatar(threadRef: ScopedThreadRef): TreeChatAssistantAvatarInfo {
  const threadShell = useQuietThreadShell(threadRef);
  const providerInstanceId =
    threadShell?.modelSelection.instanceId ?? threadShell?.providerInstanceId ?? null;
  const providers = useAtomValue(serverEnvironment.providersValueAtom(threadRef.environmentId));
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(threadRef.environmentId));

  if (providerInstanceId === null || providers === null || providers === undefined) {
    return {};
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

  const threadScopeKey = `${threadRef.environmentId}:${threadRef.threadId}`;
  const [activeScopeKey, setActiveScopeKey] = useState(threadScopeKey);
  const initialView = readTreeChatViewState(threadScopeKey);

  const [viewportEl, setViewportEl] = useState<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const rootTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const panRef = useRef<ActivePan | null>(null);
  const pointersRef = useRef<Map<number, { readonly x: number; readonly y: number }>>(new Map());
  const pinchRef = useRef<ActivePinch | null>(null);
  const activeScopeRef = useRef<string>(threadScopeKey);
  const cameraInteractionVersionRef = useRef(0);

  const [viewportSize, setViewportSize] = useState<{
    readonly width: number;
    readonly height: number;
  }>({ width: 0, height: 0 });
  const [camera, setCamera] = useState<TreeChatCameraState>(initialView.camera);
  const [centered, setCentered] = useState(initialView.centered);
  const [animateCamera, setAnimateCamera] = useState(false);
  const [isPanning, setIsPanning] = useState(false);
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
  const [rootSubmitting, setRootSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [pendingUserFocusId, setPendingUserFocusId] = useState<TreeNodeId | null>(null);
  const [pendingComposerRevealNodeId, setPendingComposerRevealNodeId] = useState<TreeNodeId | null>(
    null,
  );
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
    setCentered(nextView.centered);
    setAnimateCamera(false);
    setIsPanning(false);
    setHeightsById({});
    setFocusedNodeId(nextView.focusedNodeId);
    setComposerByNodeId(nextView.composerByNodeId);
    setDraftByNodeId(nextView.draftByNodeId);
    setRootComposerOpen(nextView.rootComposerOpen);
    setRootDraft(nextView.rootDraft);
    setRootSubmitting(false);
    setErrorMessage(null);
    setPendingUserFocusId(null);
    setPendingComposerRevealNodeId(null);
    setSessionUnseenIds(new Set());
    setOffscreenUnseenIds(new Set());
    setKnownNodes(EMPTY_KNOWN_NODES);
  }

  const snapshot = AsyncResult.getOrElse(result, () => null);
  const subscriptionFailed = AsyncResult.isFailure(result);
  const nodes: ReadonlyArray<TreeChatNode> = snapshot?.nodes ?? [];
  const compactions = snapshot?.compactions ?? [];
  const latestCompactionMs = latestCompactionTimestampMs(compactions);

  const layout = computeTreeLayout(nodes, heightsById);

  // Center initial non-empty tree on its first root at readable scale once viewport has size.
  if (
    snapshot !== null &&
    layout.nodes.length > 0 &&
    !centered &&
    viewportSize.width > 0 &&
    viewportSize.height > 0
  ) {
    setCentered(true);
    setAnimateCamera(false);
    setCamera(computeCenteredCamera(layout, viewportSize.width));
  }

  // Record initial or newly added nodes in state so newly spawned cards glide from their parent
  // and off-screen newly arrived assistant replies flag the off-screen unread dot.
  if (snapshot !== null) {
    if (knownNodes.scopeKey !== threadScopeKey) {
      setKnownNodes({
        scopeKey: threadScopeKey,
        ids: new Set(nodes.map((node) => node.id)),
        spawnOrigins: new Map(),
      });
    } else {
      const addedNodes = layout.nodes.filter((placed) => !knownNodes.ids.has(placed.node.id));
      if (addedNodes.length > 0) {
        const nextIds = new Set(knownNodes.ids);
        const nextOrigins = new Map(knownNodes.spawnOrigins);
        const newlyOffscreen: Array<TreeNodeId> = [];
        for (const placed of addedNodes) {
          nextIds.add(placed.node.id);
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
            }
          }
        }
        setKnownNodes({
          scopeKey: threadScopeKey,
          ids: nextIds,
          spawnOrigins: nextOrigins,
        });
        if (newlyOffscreen.length > 0) {
          setOffscreenUnseenIds(addIdsToSet(offscreenUnseenIds, newlyOffscreen));
          setSessionUnseenIds(addIdsToSet(sessionUnseenIds, newlyOffscreen));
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
      else if (bottom > viewportSize.height - VIEWPORT_MARGIN) {
        dy = viewportSize.height - VIEWPORT_MARGIN - bottom;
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
  const persistentUnseenIds = getUnseenAssistantNodeIds(seenState, threadRef.threadId, nodes);
  if (visible && persistentUnseenIds.size > 0) {
    const nextSessionUnseen = addIdsToSet(sessionUnseenIds, persistentUnseenIds);
    if (nextSessionUnseen !== sessionUnseenIds) {
      setSessionUnseenIds(nextSessionUnseen);
    }
  }

  // Keep refs synchronized with active thread scope and live camera outside render.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs imperative gesture and async scope refs with committed state
  useLayoutEffect(() => {
    cameraRef.current = camera;
  }, [camera]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resets transient pointer gesture refs on thread switch
  useLayoutEffect(() => {
    activeScopeRef.current = threadScopeKey;
    panRef.current = null;
    pinchRef.current = null;
    pointersRef.current.clear();
  }, [threadScopeKey]);

  // Persist per-thread camera, focus, open composers, and unsent drafts across tab/panel unmounts.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes per-thread UI state to in-memory store so tab switches preserve camera and unsent drafts
  useEffect(() => {
    writeTreeChatViewState(threadScopeKey, {
      camera,
      centered,
      focusedNodeId,
      composerByNodeId,
      draftByNodeId,
      rootComposerOpen,
      rootDraft,
    });
  }, [
    threadScopeKey,
    camera,
    centered,
    focusedNodeId,
    composerByNodeId,
    draftByNodeId,
    rootComposerOpen,
    rootDraft,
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
    return observeResize(viewport, measure);
  }, [viewportEl]);

  // Focus root composer textarea without letting the browser scroll the clipped canvas viewport.
  const emptyTreeReady = snapshot !== null && nodes.length === 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses root composer textarea with preventScroll when opened
  useLayoutEffect(() => {
    if (!visible) return;
    if (!rootComposerOpen && !emptyTreeReady) return;
    rootTextareaRef.current?.focus({ preventScroll: true });
  }, [visible, rootComposerOpen, emptyTreeReady]);

  // Keep a newly opened inline composer inside the clipped viewport without mutating scroll offsets.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures a newly opened inline composer DOM rect on the next frame and shifts the canvas camera if clipped
  useEffect(() => {
    if (pendingComposerRevealNodeId === null || viewportEl === null) return;
    const targetNodeId = pendingComposerRevealNodeId;
    const frame = requestAnimationFrame(() => {
      setPendingComposerRevealNodeId(null);
      const cards = viewportEl.querySelectorAll<HTMLElement>('[data-slot="tree-chat-card"]');
      let composerEl: HTMLElement | null = null;
      for (const card of cards) {
        if (card.dataset.nodeId === targetNodeId) {
          composerEl = card.querySelector<HTMLElement>('[data-slot="tree-chat-inline-composer"]');
          break;
        }
      }
      if (composerEl === null) return;

      const viewportRect = viewportEl.getBoundingClientRect();
      if (viewportRect.width <= 0 || viewportRect.height <= 0) return;
      const composerRect = composerEl.getBoundingClientRect();
      const pad = 16;

      let dx = 0;
      let dy = 0;
      if (composerRect.right > viewportRect.right - pad) {
        dx = viewportRect.right - pad - composerRect.right;
      } else if (composerRect.left < viewportRect.left + pad) {
        dx = viewportRect.left + pad - composerRect.left;
      }
      if (composerRect.bottom > viewportRect.bottom - pad) {
        dy = viewportRect.bottom - pad - composerRect.bottom;
      } else if (composerRect.top < viewportRect.top + pad) {
        dy = viewportRect.top + pad - composerRect.top;
      }

      if (dx !== 0 || dy !== 0) {
        setAnimateCamera(false);
        setCamera((prev) => ({
          ...prev,
          x: Math.round(prev.x + dx),
          y: Math.round(prev.y + dy),
        }));
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [pendingComposerRevealNodeId, viewportEl]);

  // Reconcile browser-local unread watermark whenever snapshot loads or panel becomes visible.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- advances browser-local tab seen watermark with live tree sequence and tab visibility
  useEffect(() => {
    if (snapshot === null) return;
    setSeenState((prev) =>
      reconcileTreeChatSeenState(prev, threadRef.threadId, snapshot.latestSeq, visible),
    );
  }, [snapshot, threadRef.threadId, visible, setSeenState]);

  // Attach native non-passive wheel listener so Ctrl+wheel / trackpad pinch zooms the canvas
  // instead of the browser window and scrollable card descendants keep native scroll.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches native non-passive wheel listener to prevent browser page zoom on Ctrl+wheel
  useEffect(() => {
    const viewport = viewportEl;
    if (!viewport) return;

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

      const isZoom = event.ctrlKey || event.metaKey;
      if (!isZoom && canDescendantConsumeWheel(event.target, viewport, deltaX, deltaY)) {
        return;
      }

      event.preventDefault();
      cameraInteractionVersionRef.current += 1;
      setPendingUserFocusId(null);
      setAnimateCamera(false);

      if (isZoom) {
        const cursorX = event.clientX - rect.left;
        const cursorY = event.clientY - rect.top;
        const factor = Math.exp(-deltaY * 0.0025);
        if (!Number.isFinite(factor)) return;
        setCamera((prev) => {
          const nextZoom = clampZoom(prev.zoom * factor);
          const worldX = (cursorX - prev.x) / prev.zoom;
          const worldY = (cursorY - prev.y) / prev.zoom;
          const nextX = Math.round(cursorX - worldX * nextZoom);
          const nextY = Math.round(cursorY - worldY * nextZoom);
          if (!Number.isFinite(nextX) || !Number.isFinite(nextY)) return prev;
          return { zoom: nextZoom, x: nextX, y: nextY };
        });
        return;
      }

      setCamera((prev) => {
        const nextX = Math.round(prev.x - deltaX);
        const nextY = Math.round(prev.y - deltaY);
        if (!Number.isFinite(nextX) || !Number.isFinite(nextY)) return prev;
        return { ...prev, x: nextX, y: nextY };
      });
    };

    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      viewport.removeEventListener("wheel", onWheel);
    };
  }, [viewportEl]);

  if (status === "unknown") return null;
  if (!enabled) return null;

  const bindViewportRef = (node: HTMLDivElement | null) => {
    viewportRef.current = node;
    setViewportEl(node);
  };

  const handleHeightChange = (nodeId: TreeNodeId, height: number) => {
    setHeightsById((prev) => (prev[nodeId] === height ? prev : { ...prev, [nodeId]: height }));
  };

  const handleFocusNode = (nodeId: TreeNodeId) => {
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
    setFocusedNodeId(nodeId);
    setComposerByNodeId((prev) => ({ ...prev, [nodeId]: mode }));
    setPendingComposerRevealNodeId(nodeId);
    if (mode.kind === "edit") {
      const targetNode = layout.nodeById.get(nodeId)?.node;
      if (targetNode !== undefined) {
        setDraftByNodeId((prev) => ({ ...prev, [nodeId]: targetNode.text }));
      }
    } else if (composerByNodeId[nodeId]?.kind === "edit") {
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
    setDraftByNodeId((prev) =>
      prev[nodeId] === nextDraft ? prev : { ...prev, [nodeId]: nextDraft },
    );
  };

  const handleCloseComposer = (nodeId: TreeNodeId) => {
    setComposerByNodeId((prev) => omitRecordKey(prev, nodeId));
    setDraftByNodeId((prev) => omitRecordKey(prev, nodeId));
  };

  const handleSubmitNode = async (input: {
    readonly parentIds: ReadonlyArray<TreeNodeId>;
    readonly text: string;
    readonly quote: string | null;
    readonly editedFromId: TreeNodeId | null;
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
      ...(input.editedFromId === null ? {} : { editedFromId: input.editedFromId }),
      clientRequestId,
    });
    if (activeScopeRef.current !== submitScopeKey) {
      return outcome._tag === "Success";
    }
    if (outcome._tag === "Success") {
      if (cameraInteractionVersionRef.current === interactionVersionAtSubmit) {
        setPendingUserFocusId(outcome.value.node.id);
      }
      return true;
    }
    if (outcome._tag === "Failure") {
      const detail = extractFailureMessage(outcome.cause);
      if (detail.startsWith("Saved card ")) {
        setErrorMessage("Card saved, but could not trigger agent.");
        return true;
      }
      setErrorMessage("Could not send card.");
      return false;
    }
    return false;
  };

  const handleSubmitRoot = () => {
    const trimmed = rootDraft.trim();
    if (trimmed.length === 0 || rootSubmitting) return;
    setRootSubmitting(true);
    void handleSubmitNode({
      parentIds: [],
      text: trimmed,
      quote: null,
      editedFromId: null,
    }).then((succeeded) => {
      setRootSubmitting(false);
      if (succeeded) {
        setRootDraft("");
        setRootComposerOpen(false);
      }
    });
  };

  const handleRootKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposingKeyEvent(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      setRootComposerOpen(false);
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      handleSubmitRoot();
    }
  };

  const handleRecenter = () => {
    if (layout.nodes.length === 0 || viewportSize.width <= 0) return;
    cameraInteractionVersionRef.current += 1;
    setPendingUserFocusId(null);
    setAnimateCamera(true);
    setCamera(computeCenteredCamera(layout, viewportSize.width));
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
    setIsPanning(false);
  };

  const handleCanvasPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 && event.pointerType === "mouse") return;
    // Keep mouse drags inside cards available for text selection (and let pointerdown reach
    // viewport listeners for selection tracking), while touch/pen gestures pan and pinch freely.
    if (
      event.pointerType === "mouse" &&
      event.target instanceof Element &&
      event.target.closest('[data-slot="tree-chat-card"]') !== null
    ) {
      return;
    }
    setAnimateCamera(false);
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    trySetPointerCapture(event.currentTarget, event.pointerId);

    if (pointersRef.current.size === 2) {
      cameraInteractionVersionRef.current += 1;
      setPendingUserFocusId(null);
      anchorPinchFromPointers();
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
        const nextZoom = clampZoom((pinch.startZoom * distance) / pinch.startDistance);
        const midX = (first.x + second.x) / 2 - rect.left;
        const midY = (first.y + second.y) / 2 - rect.top;
        setCamera({
          zoom: nextZoom,
          x: Math.round(midX - pinch.anchorWorldX * nextZoom),
          y: Math.round(midY - pinch.anchorWorldY * nextZoom),
        });
      }
      return;
    }

    const pan = panRef.current;
    if (pan === null || pan.pointerId !== event.pointerId) return;
    const dx = event.clientX - pan.startClientX;
    const dy = event.clientY - pan.startClientY;
    if (!pan.moved && Math.hypot(dx, dy) >= 4) {
      panRef.current = { ...pan, moved: true };
      cameraInteractionVersionRef.current += 1;
      setPendingUserFocusId(null);
      setIsPanning(true);
    }
    if (pan.moved || Math.hypot(dx, dy) >= 4) {
      setCamera((prev) => ({
        ...prev,
        x: Math.round(pan.startCameraX + dx),
        y: Math.round(pan.startCameraY + dy),
      }));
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
      setIsPanning(false);
      return;
    }

    const pan = panRef.current;
    const wasDrag = pan?.pointerId === event.pointerId ? pan.moved : true;
    if (pan?.pointerId === event.pointerId) {
      panRef.current = null;
      setIsPanning(false);
    }
    if (hadPointer && !wasDrag) {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed) {
        setFocusedNodeId(null);
      }
    }
  };

  const svgWidth = Math.max(1, layout.bounds.maxX + 200);
  const svgHeight = Math.max(1, layout.bounds.maxY + 200);
  const cameraKey = `${camera.x}:${camera.y}:${camera.zoom.toFixed(3)}`;
  const isLoading = snapshot === null && !subscriptionFailed;
  const offscreenUnseenDot = offscreenUnseenIds.size > 0;

  return (
    <div
      ref={bindViewportRef}
      data-slot="tree-chat-panel"
      data-thread-id={threadRef.threadId}
      data-camera-x={camera.x}
      data-camera-y={camera.y}
      data-camera-zoom={camera.zoom.toFixed(2)}
      className={cn(
        "relative flex min-h-0 flex-1 overflow-clip bg-background select-none touch-none",
        isPanning ? "cursor-grabbing" : "cursor-grab",
      )}
      onPointerDown={handleCanvasPointerDown}
      onPointerMove={handleCanvasPointerMove}
      onPointerUp={handleCanvasPointerEnd}
      onPointerCancel={handleCanvasPointerEnd}
      onLostPointerCapture={handleCanvasPointerEnd}
    >
      {isLoading ? (
        <div data-slot="tree-chat-loading" className="m-auto text-xs text-muted-foreground">
          Loading Tree Chat...
        </div>
      ) : nodes.length === 0 ? (
        <div
          data-slot="tree-chat-empty"
          className="m-auto flex w-full max-w-[340px] cursor-default flex-col gap-2 px-4 select-text"
          onPointerDown={(event) => event.stopPropagation()}
        >
          <div className="rounded-xl border border-border bg-card p-3 shadow-xs">
            <textarea
              ref={rootTextareaRef}
              data-slot="tree-chat-root-input"
              rows={3}
              value={rootDraft}
              placeholder="Start a tree card..."
              onChange={(event) => setRootDraft(event.target.value)}
              onKeyDown={handleRootKeyDown}
              className="w-full resize-none bg-transparent font-(family-name:--font-composer,var(--font-sans)) text-(length:--font-size-prompt,var(--text-sm)) leading-relaxed text-foreground outline-none placeholder:text-placeholder max-sm:pointer-coarse:text-(length:--font-size-prompt-touch)"
            />
            <div className="mt-2 flex items-center justify-end">
              <Button
                type="button"
                size="xs"
                variant="default"
                data-slot="tree-chat-root-submit"
                disabled={rootSubmitting || rootDraft.trim().length === 0}
                onClick={handleSubmitRoot}
              >
                <SendHorizontal className="size-3" />
                <span>Send</span>
              </Button>
            </div>
          </div>
          {errorMessage !== null || subscriptionFailed ? (
            <p className="text-center text-xs text-destructive">
              {errorMessage ?? "Could not load Tree Chat."}
            </p>
          ) : null}
        </div>
      ) : (
        <>
          <div
            data-slot="tree-chat-stage"
            data-animate-pan={animateCamera ? "true" : "false"}
            style={{
              transform: `translate3d(${camera.x}px, ${camera.y}px, 0) scale(${camera.zoom})`,
              transformOrigin: "0 0",
            }}
            className="absolute top-0 left-0"
          >
            <svg
              aria-hidden
              width={svgWidth}
              height={svgHeight}
              className="pointer-events-none absolute top-0 left-0 overflow-visible"
            >
              {layout.edges.map((edge) => {
                const active =
                  focusedNodeId !== null &&
                  (edge.fromId === focusedNodeId || edge.toId === focusedNodeId);
                return (
                  <path
                    key={edge.id}
                    data-slot="tree-chat-edge"
                    d={edge.path}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={active ? 1.75 : 1.25}
                    strokeOpacity={active ? 0.45 : 0.18}
                  />
                );
              })}
            </svg>

            {layout.nodes.map((placed) => {
              const nodeMs = Date.parse(placed.node.createdAt);
              const compacted =
                latestCompactionMs !== null &&
                Number.isFinite(nodeMs) &&
                nodeMs < latestCompactionMs;
              const unseen =
                sessionUnseenIds.has(placed.node.id) || persistentUnseenIds.has(placed.node.id);
              return (
                <TreeChatCard
                  key={placed.node.id}
                  node={placed.node}
                  x={placed.x}
                  y={placed.y}
                  width={placed.width}
                  spawnOrigin={knownNodes.spawnOrigins.get(placed.node.id)}
                  focused={focusedNodeId === placed.node.id}
                  compacted={compacted}
                  unseen={unseen}
                  composer={composerByNodeId[placed.node.id] ?? null}
                  draft={draftByNodeId[placed.node.id] ?? ""}
                  assistantAvatar={assistantAvatar}
                  onFocus={handleFocusNode}
                  onOpenComposer={handleOpenComposer}
                  onClearQuote={handleClearQuote}
                  onDraftChange={handleDraftChange}
                  onCloseComposer={handleCloseComposer}
                  onSubmitReply={handleSubmitNode}
                  onHeightChange={handleHeightChange}
                />
              );
            })}
          </div>

          <TreeChatSelectionToolbar
            viewport={viewportEl}
            visible={visible}
            cameraKey={cameraKey}
            onQuoteReply={(nodeId, quote) => handleOpenComposer(nodeId, { kind: "reply", quote })}
          />

          <div
            className="pointer-events-none absolute right-3 bottom-3 z-20 flex items-center gap-1.5"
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
            <Button
              type="button"
              size="icon-sm-pill"
              variant="glass"
              data-slot="tree-chat-recenter-trigger"
              aria-label="Recenter tree"
              className="pointer-events-auto"
              onClick={handleRecenter}
            >
              <LocateFixed className="size-3.5" />
            </Button>
            <Button
              type="button"
              size="icon-sm-pill"
              variant="glass"
              data-slot="tree-chat-new-root-trigger"
              aria-label="New root card"
              className="pointer-events-auto"
              onClick={() => setRootComposerOpen((open) => !open)}
            >
              <Plus className="size-4" />
            </Button>
          </div>

          {rootComposerOpen ? (
            <div
              data-slot="tree-chat-root-composer"
              className="absolute right-3 bottom-13 z-20 max-h-[calc(100%-64px)] w-[min(320px,calc(100%-24px))] cursor-default overflow-y-auto rounded-xl border border-border bg-popover p-2.5 shadow-md select-text"
              onPointerDown={(event) => event.stopPropagation()}
            >
              <textarea
                ref={rootTextareaRef}
                data-slot="tree-chat-root-input"
                rows={2}
                value={rootDraft}
                placeholder="New root card..."
                onChange={(event) => setRootDraft(event.target.value)}
                onKeyDown={handleRootKeyDown}
                className="w-full resize-none bg-transparent font-(family-name:--font-composer,var(--font-sans)) text-(length:--font-size-prompt,var(--text-sm)) leading-relaxed text-foreground outline-none placeholder:text-placeholder max-sm:pointer-coarse:text-(length:--font-size-prompt-touch)"
              />
              <div className="mt-1.5 flex items-center justify-end gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost-muted"
                  onClick={() => setRootComposerOpen(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="default"
                  data-slot="tree-chat-root-submit"
                  disabled={rootSubmitting || rootDraft.trim().length === 0}
                  onClick={handleSubmitRoot}
                >
                  <SendHorizontal className="size-3" />
                  <span>Send</span>
                </Button>
              </div>
            </div>
          ) : null}

          {errorMessage !== null ? (
            <p className="pointer-events-none absolute bottom-3 left-3 z-20 rounded-md border border-destructive/30 bg-background/90 px-2.5 py-1 text-xs text-destructive shadow-xs">
              {errorMessage}
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}
