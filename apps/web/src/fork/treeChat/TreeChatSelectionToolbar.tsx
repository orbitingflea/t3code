import { TREE_CHAT_MAX_QUOTE_LENGTH, TreeNodeId } from "@t3tools/contracts";
import { CornerDownRight } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../components/ui/button";
import { isSelectionRectVisible, observeSelectionActions } from "../../lib/selectionActions";

const MIN_SELECTION_TOOLBAR_ZOOM = 0.6;

interface CapturedTreeSelection {
  readonly nodeId: TreeNodeId;
  readonly quote: string;
  readonly rect: {
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
    readonly width: number;
  };
  readonly viewportRect: {
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
  };
}

export function clampTreeChatQuote(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= TREE_CHAT_MAX_QUOTE_LENGTH) return trimmed;
  return trimmed.slice(0, TREE_CHAT_MAX_QUOTE_LENGTH);
}

function captureTreeChatSelection(viewport: HTMLElement): CapturedTreeSelection | null {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const quote = clampTreeChatQuote(selection.toString());
  if (quote.length === 0) return null;

  const range = selection.getRangeAt(0);
  const ancestor =
    range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
      ? (range.commonAncestorContainer as HTMLElement)
      : range.commonAncestorContainer.parentElement;
  if (!ancestor || !viewport.contains(ancestor)) return null;

  const bodyEl = ancestor.closest<HTMLElement>('[data-slot="tree-chat-card-body"]');
  if (!bodyEl || !viewport.contains(bodyEl)) return null;

  const cardEl = bodyEl.closest<HTMLElement>('[data-slot="tree-chat-card"]');
  const rawNodeId = cardEl?.dataset.nodeId;
  if (!rawNodeId) return null;

  const rangeRect = range.getBoundingClientRect();
  if (rangeRect.width <= 0 && rangeRect.height <= 0) return null;

  const viewportRect = viewport.getBoundingClientRect();
  const bodyRect = bodyEl.getBoundingClientRect();
  if (!isSelectionRectVisible(rangeRect, [viewportRect, bodyRect])) return null;

  return {
    nodeId: TreeNodeId.make(rawNodeId),
    quote,
    rect: {
      left: rangeRect.left,
      top: rangeRect.top,
      right: rangeRect.right,
      bottom: rangeRect.bottom,
      width: rangeRect.width,
    },
    viewportRect: {
      left: viewportRect.left,
      top: viewportRect.top,
      right: viewportRect.right,
      bottom: viewportRect.bottom,
    },
  };
}

function computeToolbarCoordinates(
  selectionRect: CapturedTreeSelection["rect"],
  viewportRect: CapturedTreeSelection["viewportRect"],
  toolbarWidth: number,
  toolbarHeight: number,
): { readonly left: number; readonly top: number } {
  const margin = 8;
  const gap = 8;
  const minLeft = Math.max(margin, viewportRect.left + margin);
  const maxLeft = Math.max(
    minLeft,
    Math.min(window.innerWidth - toolbarWidth - margin, viewportRect.right - toolbarWidth - margin),
  );
  const preferredLeft = selectionRect.left + selectionRect.width / 2 - toolbarWidth / 2;
  const left = Math.max(minLeft, Math.min(preferredLeft, maxLeft));

  const minTop = Math.max(margin, viewportRect.top + margin);
  const maxTop = Math.max(
    minTop,
    Math.min(
      window.innerHeight - toolbarHeight - margin,
      viewportRect.bottom - toolbarHeight - margin,
    ),
  );

  const aboveTop = selectionRect.top - toolbarHeight - gap;
  if (aboveTop >= minTop && aboveTop <= maxTop) {
    return { left, top: aboveTop };
  }
  const belowTop = selectionRect.bottom + gap;
  if (belowTop >= minTop && belowTop <= maxTop) {
    return { left, top: belowTop };
  }
  return {
    left,
    top: Math.max(minTop, Math.min(belowTop, maxTop)),
  };
}

export function TreeChatSelectionToolbar(props: {
  readonly viewport: HTMLElement | null;
  readonly visible: boolean;
  readonly zoom: number;
  readonly cameraKey: string;
  readonly onQuoteReply: (nodeId: TreeNodeId, quote: string) => void;
}) {
  const { viewport, visible, zoom, cameraKey, onQuoteReply } = props;
  const active = visible && zoom >= MIN_SELECTION_TOOLBAR_ZOOM;
  const [captured, setCaptured] = useState<CapturedTreeSelection | null>(null);
  const [prevCameraKey, setPrevCameraKey] = useState(cameraKey);
  const toolbarRef = useRef<HTMLButtonElement | null>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);

  if (prevCameraKey !== cameraKey) {
    setPrevCameraKey(cameraKey);
    if (captured !== null) {
      setCaptured(null);
    }
  }
  if (!active && captured !== null) {
    setCaptured(null);
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures portaled toolbar dimensions and places it clear of the selected text before paint
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !captured || !viewport) return;
    const rect = toolbar.getBoundingClientRect();
    const viewportRect = viewport.getBoundingClientRect();
    const coords = computeToolbarCoordinates(captured.rect, viewportRect, rect.width, rect.height);
    toolbar.style.left = `${Math.round(coords.left)}px`;
    toolbar.style.top = `${Math.round(coords.top)}px`;
  }, [captured, viewport]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document selectionchange and viewport pointer/mouseup events to track card text selections
  useEffect(() => {
    if (!viewport || !active) return;
    const clear = () => setCaptured(null);
    const update = () => {
      setCaptured(captureTreeChatSelection(viewport));
    };

    const actions = observeSelectionActions({
      element: viewport,
      getActionElement: () => toolbarRef.current,
      restoreAfterScroll: false,
      immediateMultiClick: true,
      onSelection: update,
      onDismiss: clear,
    });
    actionsRef.current = actions;

    // Also handle direct mouseup events (including synthetic test dispatches without pointerdown).
    const onViewportMouseUp = (event: MouseEvent) => {
      if (event.button !== 0) return;
      if (toolbarRef.current?.contains(event.target as Node)) return;
      update();
    };

    viewport.addEventListener("mouseup", onViewportMouseUp);
    document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      viewport.removeEventListener("mouseup", onViewportMouseUp);
      document.removeEventListener("selectionchange", actions.selectionChanged);
      actions.dispose();
      actionsRef.current = null;
    };
  }, [viewport, active]);

  if (!active || !viewport || !captured) return null;

  const initialCoords = computeToolbarCoordinates(captured.rect, captured.viewportRect, 144, 30);
  const portalTarget = viewport.closest<HTMLElement>("[data-base-ui-portal]") ?? document.body;

  return createPortal(
    <Button
      ref={toolbarRef}
      type="button"
      size="sm-pill"
      variant="glass"
      data-slot="tree-chat-quote-action"
      className="fixed z-50 max-w-[calc(100vw-1rem)]"
      style={{
        left: `${Math.round(initialCoords.left)}px`,
        top: `${Math.round(initialCoords.top)}px`,
      }}
      onPointerDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onClick={(event) => {
        event.stopPropagation();
        const { nodeId, quote } = captured;
        actionsRef.current?.cancel();
        setCaptured(null);
        window.getSelection()?.removeAllRanges();
        onQuoteReply(nodeId, quote);
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (
          event.key === "Escape" &&
          !event.nativeEvent.isComposing &&
          event.nativeEvent.keyCode !== 229
        ) {
          event.preventDefault();
          actionsRef.current?.cancel();
          setCaptured(null);
        }
      }}
    >
      <CornerDownRight aria-hidden="true" className="size-3" />
      <span>Reply to quote</span>
    </Button>,
    portalTarget,
  );
}
