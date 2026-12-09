import "./treeChat.css";

import type { ScopedThreadRef, TreeChatNode, TreeNodeId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { Plus, SendHorizontal } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { cn, randomUUID } from "../../lib/utils";
import { TreeChatCard, type TreeCardComposerMode } from "./TreeChatCard";
import { useTreeChatPanelStatus } from "./treeChatCapability";
import { postTreeChatUserNode, useTreeChatSnapshot } from "./treeChatState";
import {
  getUnseenAssistantNodeIds,
  reconcileTreeChatSeenState,
  useTreeChatSeenState,
} from "./treeChatUnread";
import { computeTreeLayout, TREE_CARD_WIDTH } from "./treeLayout";

const MIN_ZOOM = 0.35;
const MAX_ZOOM = 1.85;
const VIEWPORT_MARGIN = 36;

interface CameraState {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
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
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
}

function omitComposerKey(
  record: Readonly<Record<string, TreeCardComposerMode>>,
  key: string,
): Readonly<Record<string, TreeCardComposerMode>> {
  if (!(key in record)) return record;
  const next: Record<string, TreeCardComposerMode> = {};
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

export function TreeChatPanel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly visible: boolean;
}) {
  const { threadRef, visible } = props;
  const status = useTreeChatPanelStatus(threadRef.environmentId);
  const enabled = status === "on";
  const result = useTreeChatSnapshot(threadRef, enabled);
  const [seenState, setSeenState] = useTreeChatSeenState(threadRef.environmentId);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const panRef = useRef<ActivePan | null>(null);
  const pointersRef = useRef<Map<number, { readonly x: number; readonly y: number }>>(new Map());
  const pinchRef = useRef<ActivePinch | null>(null);
  const centeredThreadRef = useRef<string | null>(null);
  const pendingUserFocusIdsRef = useRef<Set<TreeNodeId>>(new Set());
  const checkedOffscreenIdsRef = useRef<Set<TreeNodeId>>(new Set());
  const offscreenScopeRef = useRef<string | null>(null);

  const [camera, setCamera] = useState<CameraState>({ x: 0, y: 0, zoom: 1 });
  const [animateCamera, setAnimateCamera] = useState(false);
  const [isPanning, setIsPanning] = useState(false);
  const [heightsById, setHeightsById] = useState<Readonly<Record<string, number>>>({});
  const [focusedNodeId, setFocusedNodeId] = useState<TreeNodeId | null>(null);
  const [composerByNodeId, setComposerByNodeId] = useState<
    Readonly<Record<string, TreeCardComposerMode>>
  >({});
  const [rootComposerOpen, setRootComposerOpen] = useState(false);
  const [rootDraft, setRootDraft] = useState("");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [offscreenUnseenDot, setOffscreenUnseenDot] = useState(false);
  const [knownNodes, setKnownNodes] = useState<KnownNodesState>(EMPTY_KNOWN_NODES);

  const threadScopeKey = `${threadRef.environmentId}:${threadRef.threadId}`;
  const [activeScopeKey, setActiveScopeKey] = useState(threadScopeKey);
  if (activeScopeKey !== threadScopeKey) {
    setActiveScopeKey(threadScopeKey);
    setHeightsById({});
    setFocusedNodeId(null);
    setComposerByNodeId({});
    setRootComposerOpen(false);
    setRootDraft("");
    setErrorMessage(null);
    setOffscreenUnseenDot(false);
    setAnimateCamera(false);
    setKnownNodes(EMPTY_KNOWN_NODES);
  }

  const snapshot = AsyncResult.getOrElse(result, () => null);
  const subscriptionFailed = AsyncResult.isFailure(result);
  const nodes: ReadonlyArray<TreeChatNode> = snapshot?.nodes ?? [];
  const compactions = snapshot?.compactions ?? [];
  const latestCompactionMs = latestCompactionTimestampMs(compactions);

  const layout = computeTreeLayout(nodes, heightsById);

  // Record initial or newly added nodes in state so newly spawned cards glide from their parent.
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
        }
        setKnownNodes({
          scopeKey: threadScopeKey,
          ids: nextIds,
          spawnOrigins: nextOrigins,
        });
      }
    }
  }

  // Flag read-only off-screen dot when an assistant card arrives outside the visible viewport.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures viewport bounds via requestAnimationFrame for newly arrived assistant cards without moving the camera
  useEffect(() => {
    if (snapshot === null) return;
    if (offscreenScopeRef.current !== threadScopeKey) {
      offscreenScopeRef.current = threadScopeKey;
      checkedOffscreenIdsRef.current = new Set(nodes.map((node) => node.id));
      return;
    }
    const frame = requestAnimationFrame(() => {
      const viewport = viewportRef.current;
      let newlyArrivedOffscreenAssistant = false;
      for (const placed of layout.nodes) {
        if (checkedOffscreenIdsRef.current.has(placed.node.id)) continue;
        checkedOffscreenIdsRef.current.add(placed.node.id);
        if (placed.node.role === "assistant" && viewport !== null) {
          const rect = viewport.getBoundingClientRect();
          const screenLeft = placed.x * camera.zoom + camera.x;
          const screenRight = (placed.x + placed.width) * camera.zoom + camera.x;
          const screenTop = placed.y * camera.zoom + camera.y;
          const screenBottom = (placed.y + placed.height) * camera.zoom + camera.y;
          const inside =
            screenRight > 0 &&
            screenLeft < rect.width &&
            screenBottom > 0 &&
            screenTop < rect.height;
          if (!inside) {
            newlyArrivedOffscreenAssistant = true;
          }
        }
      }
      if (newlyArrivedOffscreenAssistant) {
        setOffscreenUnseenDot(true);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [snapshot, nodes, layout.nodes, camera.x, camera.y, camera.zoom, threadScopeKey]);

  // Center initial non-empty tree on its first root at readable scale once per thread.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- centers the initial camera on first measured viewport size when a thread tree loads
  useLayoutEffect(() => {
    if (snapshot === null || layout.nodes.length === 0) return;
    if (centeredThreadRef.current === threadScopeKey) return;
    const viewport = viewportRef.current;
    if (!viewport) return;
    const rect = viewport.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    centeredThreadRef.current = threadScopeKey;
    const firstRoot =
      layout.nodes.find((placed) => placed.primaryParentId === null) ?? layout.nodes[0]!;
    const minInitialZoom = rect.width < 440 ? 0.52 : 0.62;
    const treeSpanWidth = Math.max(layout.bounds.width, TREE_CARD_WIDTH);
    const fitWidthZoom = (rect.width - 32) / treeSpanWidth;
    const initialZoom = clampZoom(Math.min(1, Math.max(minInitialZoom, fitWidthZoom)));
    const fitsHorizontally = treeSpanWidth * initialZoom <= rect.width - 16;
    const focusCenterX = fitsHorizontally
      ? layout.bounds.minX + layout.bounds.width / 2
      : firstRoot.x + firstRoot.width / 2;
    const nextX = Math.round(rect.width / 2 - focusCenterX * initialZoom);
    const nextY = Math.round(Math.max(20, 28 - firstRoot.y * initialZoom));
    setAnimateCamera(false);
    setCamera({ x: nextX, y: nextY, zoom: initialZoom });
  }, [snapshot, layout.nodes, layout.bounds.width, layout.bounds.minX, threadScopeKey]);

  // Gently pan to a newly posted user card ONLY if it falls outside the visible viewport.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- schedules a gentle camera pan via requestAnimationFrame when a newly posted user card falls outside the viewport
  useEffect(() => {
    if (pendingUserFocusIdsRef.current.size === 0) return;
    const frame = requestAnimationFrame(() => {
      const viewport = viewportRef.current;
      if (!viewport) return;
      const rect = viewport.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const targets = Array.from(pendingUserFocusIdsRef.current);
      for (const targetId of targets) {
        const placed = layout.nodeById.get(targetId);
        if (placed === undefined) continue;
        pendingUserFocusIdsRef.current.delete(targetId);

        const left = placed.x * camera.zoom + camera.x;
        const right = (placed.x + placed.width) * camera.zoom + camera.x;
        const top = placed.y * camera.zoom + camera.y;
        const bottom = (placed.y + placed.height) * camera.zoom + camera.y;

        let dx = 0;
        let dy = 0;
        if (left < VIEWPORT_MARGIN) dx = VIEWPORT_MARGIN - left;
        else if (right > rect.width - VIEWPORT_MARGIN) dx = rect.width - VIEWPORT_MARGIN - right;

        if (top < VIEWPORT_MARGIN) dy = VIEWPORT_MARGIN - top;
        else if (bottom > rect.height - VIEWPORT_MARGIN)
          dy = rect.height - VIEWPORT_MARGIN - bottom;

        if (dx !== 0 || dy !== 0) {
          setAnimateCamera(true);
          setCamera((prev) => ({
            ...prev,
            x: Math.round(prev.x + dx),
            y: Math.round(prev.y + dy),
          }));
        }
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [layout.nodeById, camera.x, camera.y, camera.zoom]);

  // Reconcile browser-local unread watermark whenever snapshot loads or panel becomes visible.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reconciles browser-local seen watermark with live tree sequence and tab visibility
  useEffect(() => {
    if (snapshot === null) return;
    setSeenState((prev) =>
      reconcileTreeChatSeenState(prev, threadRef.threadId, snapshot.latestSeq, visible),
    );
  }, [snapshot, threadRef.threadId, visible, setSeenState]);

  const unseenIds = getUnseenAssistantNodeIds(seenState, threadRef.threadId, nodes);

  if (status === "unknown") return null;
  if (!enabled) return null;

  const handleHeightChange = (nodeId: TreeNodeId, height: number) => {
    setHeightsById((prev) => (prev[nodeId] === height ? prev : { ...prev, [nodeId]: height }));
  };

  const handleSubmitNode = (input: {
    readonly parentIds: ReadonlyArray<TreeNodeId>;
    readonly text: string;
    readonly quote: string | null;
    readonly editedFromId: TreeNodeId | null;
  }) => {
    setErrorMessage(null);
    const clientRequestId = randomUUID();
    void postTreeChatUserNode(threadRef.environmentId, {
      threadId: threadRef.threadId,
      parentIds: [...input.parentIds],
      text: input.text,
      ...(input.quote === null ? {} : { quote: input.quote }),
      ...(input.editedFromId === null ? {} : { editedFromId: input.editedFromId }),
      clientRequestId,
    }).then((outcome) => {
      if (outcome._tag === "Success") {
        pendingUserFocusIdsRef.current.add(outcome.value.node.id);
      } else if (outcome._tag === "Failure") {
        setErrorMessage("Could not send card.");
      }
    });
  };

  const handleSubmitRoot = () => {
    const trimmed = rootDraft.trim();
    if (trimmed.length === 0) return;
    setRootDraft("");
    setRootComposerOpen(false);
    handleSubmitNode({
      parentIds: [],
      text: trimmed,
      quote: null,
      editedFromId: null,
    });
  };

  const handleRootKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      setRootComposerOpen(false);
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      handleSubmitRoot();
    }
  };

  const handleCanvasPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 && event.pointerType === "mouse") return;
    setAnimateCamera(false);
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    event.currentTarget.setPointerCapture(event.pointerId);

    if (pointersRef.current.size === 2) {
      const [first, second] = [...pointersRef.current.values()];
      const viewport = viewportRef.current;
      if (first && second && viewport) {
        const rect = viewport.getBoundingClientRect();
        const midX = (first.x + second.x) / 2 - rect.left;
        const midY = (first.y + second.y) / 2 - rect.top;
        pinchRef.current = {
          startDistance: Math.max(1, Math.hypot(second.x - first.x, second.y - first.y)),
          startZoom: camera.zoom,
          anchorWorldX: (midX - camera.x) / camera.zoom,
          anchorWorldY: (midY - camera.y) / camera.zoom,
        };
        panRef.current = null;
        setIsPanning(false);
      }
      return;
    }

    if (pointersRef.current.size === 1) {
      panRef.current = {
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startCameraX: camera.x,
        startCameraY: camera.y,
        moved: false,
      };
    }
  };

  const handleCanvasPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (pointersRef.current.has(event.pointerId)) {
      pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    }

    const pinch = pinchRef.current;
    if (pinch !== null && pointersRef.current.size === 2) {
      const [first, second] = [...pointersRef.current.values()];
      const viewport = viewportRef.current;
      if (first && second && viewport) {
        const rect = viewport.getBoundingClientRect();
        const distance = Math.max(1, Math.hypot(second.x - first.x, second.y - first.y));
        const nextZoom = clampZoom((pinch.startZoom * distance) / pinch.startDistance);
        const midX = (first.x + second.x) / 2 - rect.left;
        const midY = (first.y + second.y) / 2 - rect.top;
        setOffscreenUnseenDot(false);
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
      setIsPanning(true);
      setOffscreenUnseenDot(false);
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
    pointersRef.current.delete(event.pointerId);
    if (pointersRef.current.size < 2) {
      pinchRef.current = null;
    }
    const pan = panRef.current;
    const wasDrag = pan?.pointerId === event.pointerId ? pan.moved : true;
    if (pan?.pointerId === event.pointerId) {
      panRef.current = null;
      setIsPanning(false);
    }
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (!wasDrag) {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed) {
        setFocusedNodeId(null);
      }
    }
  };

  const handleCanvasWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    setAnimateCamera(false);
    setOffscreenUnseenDot(false);
    const viewport = viewportRef.current;
    if (!viewport) return;

    if (event.ctrlKey || event.metaKey) {
      const rect = viewport.getBoundingClientRect();
      const cursorX = event.clientX - rect.left;
      const cursorY = event.clientY - rect.top;
      const factor = Math.exp(-event.deltaY * 0.0025);
      setCamera((prev) => {
        const nextZoom = clampZoom(prev.zoom * factor);
        const worldX = (cursorX - prev.x) / prev.zoom;
        const worldY = (cursorY - prev.y) / prev.zoom;
        return {
          zoom: nextZoom,
          x: Math.round(cursorX - worldX * nextZoom),
          y: Math.round(cursorY - worldY * nextZoom),
        };
      });
      return;
    }

    setCamera((prev) => ({
      ...prev,
      x: Math.round(prev.x - event.deltaX),
      y: Math.round(prev.y - event.deltaY),
    }));
  };

  const svgWidth = Math.max(1, layout.bounds.maxX + 200);
  const svgHeight = Math.max(1, layout.bounds.maxY + 200);

  return (
    <div
      ref={viewportRef}
      data-slot="tree-chat-panel"
      data-thread-id={threadRef.threadId}
      data-camera-x={camera.x}
      data-camera-y={camera.y}
      data-camera-zoom={camera.zoom.toFixed(2)}
      className={cn(
        "relative flex min-h-0 flex-1 overflow-hidden bg-background/60 select-none touch-none",
        isPanning ? "cursor-grabbing" : "cursor-grab",
      )}
      onPointerDown={handleCanvasPointerDown}
      onPointerMove={handleCanvasPointerMove}
      onPointerUp={handleCanvasPointerEnd}
      onPointerCancel={handleCanvasPointerEnd}
      onWheel={handleCanvasWheel}
    >
      {nodes.length === 0 ? (
        <div
          data-slot="tree-chat-empty"
          className="m-auto flex w-full max-w-[340px] cursor-default flex-col gap-2 px-4 select-text"
          onPointerDown={(event) => event.stopPropagation()}
        >
          <div className="rounded-xl border border-border bg-card p-3 shadow-xs">
            <textarea
              data-slot="tree-chat-root-input"
              rows={3}
              value={rootDraft}
              placeholder="Start a tree card..."
              onChange={(event) => setRootDraft(event.target.value)}
              onKeyDown={handleRootKeyDown}
              className="w-full resize-none bg-transparent text-xs leading-relaxed text-foreground outline-none placeholder:text-muted-foreground/70"
            />
            <div className="mt-2 flex items-center justify-end">
              <button
                type="button"
                data-slot="tree-chat-root-submit"
                disabled={rootDraft.trim().length === 0}
                onClick={handleSubmitRoot}
                className="inline-flex h-7 items-center gap-1 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground transition-opacity disabled:opacity-40"
              >
                <SendHorizontal className="size-3" />
                <span>Send</span>
              </button>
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
                  unseen={unseenIds.has(placed.node.id)}
                  composer={composerByNodeId[placed.node.id] ?? null}
                  onFocus={(nodeId) => setFocusedNodeId(nodeId)}
                  onOpenComposer={(nodeId, mode) =>
                    setComposerByNodeId((prev) => ({ ...prev, [nodeId]: mode }))
                  }
                  onCloseComposer={(nodeId) =>
                    setComposerByNodeId((prev) => omitComposerKey(prev, nodeId))
                  }
                  onSubmitReply={handleSubmitNode}
                  onHeightChange={handleHeightChange}
                />
              );
            })}
          </div>

          <div
            className="pointer-events-none absolute right-3 bottom-3 flex items-center gap-2"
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
            <button
              type="button"
              data-slot="tree-chat-new-root-trigger"
              aria-label="New root card"
              onClick={() => setRootComposerOpen((open) => !open)}
              className="pointer-events-auto inline-flex size-8 items-center justify-center rounded-full border border-border bg-card text-muted-foreground shadow-sm transition-colors hover:bg-accent hover:text-foreground"
            >
              <Plus className="size-4" />
            </button>
          </div>

          {rootComposerOpen ? (
            <div
              data-slot="tree-chat-root-composer"
              className="absolute right-3 bottom-13 z-20 w-[min(320px,calc(100%-24px))] cursor-default rounded-xl border border-border bg-popover p-2.5 shadow-md select-text"
              onPointerDown={(event) => event.stopPropagation()}
            >
              <textarea
                data-slot="tree-chat-root-input"
                rows={2}
                value={rootDraft}
                placeholder="New root card..."
                onChange={(event) => setRootDraft(event.target.value)}
                onKeyDown={handleRootKeyDown}
                className="w-full resize-none bg-transparent text-xs leading-relaxed text-foreground outline-none placeholder:text-muted-foreground/70"
              />
              <div className="mt-1.5 flex items-center justify-end gap-1.5">
                <button
                  type="button"
                  className="inline-flex h-6 items-center rounded-md px-2 text-2xs text-muted-foreground hover:bg-accent hover:text-foreground"
                  onClick={() => setRootComposerOpen(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  data-slot="tree-chat-root-submit"
                  disabled={rootDraft.trim().length === 0}
                  onClick={handleSubmitRoot}
                  className="inline-flex h-6 items-center gap-1 rounded-md bg-primary px-2 text-2xs font-medium text-primary-foreground transition-opacity disabled:opacity-40"
                >
                  <SendHorizontal className="size-3" />
                  <span>Send</span>
                </button>
              </div>
            </div>
          ) : null}

          {errorMessage !== null ? (
            <p className="pointer-events-none absolute bottom-3 left-3 rounded-md border border-destructive/30 bg-background/90 px-2.5 py-1 text-xs text-destructive shadow-xs">
              {errorMessage}
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}
