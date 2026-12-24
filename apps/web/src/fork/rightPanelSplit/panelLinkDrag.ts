import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { createContext, useContext, useSyncExternalStore } from "react";

import "./panelLinkDrag.css";

/** Marks a drag as a panel link; a dragover can read only `types`, never the data. */
const PANEL_LINK_DRAG_TYPE = "application/x-t3code-panel-link";

/** The surface an open activated in the panel, read at its own write; null when it opened none. */
export type OpenedSurface = string | null;

/** A dragged link that can open in `panelRef`'s right panel. */
export interface PanelLink {
  readonly panelRef: ScopedThreadRef;
  readonly open: (signal?: AbortSignal) => OpenedSurface | Promise<OpenedSurface>;
}

/** The ChatView panel a Files tree inside it opens files in; provided by the panel's drop scope. */
export const PanelLinkOwnerContext = createContext<ScopedThreadRef | null>(null);

export function usePanelLinkOwner(): ScopedThreadRef | null {
  return useContext(PanelLinkOwnerContext);
}

interface DragStart {
  readonly dataTransfer: DataTransfer | null;
  readonly target?: EventTarget | null;
  readonly nativeEvent?: { readonly target: EventTarget | null };
  preventDefault(): void;
}

/** Dragging selected text starts on a Text node and bubbles to an enclosing anchor; leave it as text. */
function isTextSelectionDrag(event: DragStart): boolean {
  const source = event.nativeEvent?.target ?? event.target;
  return source instanceof Node && source.nodeType === Node.TEXT_NODE;
}

interface Entry {
  readonly token: number;
  readonly panelKey: string;
  readonly link: PanelLink;
  /** A dragover carrying the marker reached this document, so the drag start is over. */
  armed: boolean;
}

// The open is a closure, so it cannot ride in `dataTransfer`; one drag runs at a time.
let entry: Entry | null = null;
let nextToken = 0;
const subscribers = new Set<() => void>();

const notify = () => {
  for (const subscriber of subscribers) subscriber();
};

/** Marks the document while a link drag is past its start; `panelLinkDrag.css` reads it. */
function markArmed(armed: boolean) {
  document.documentElement.toggleAttribute("data-panel-link-drag", armed);
}

const onDragOver = (event: DragEvent) => {
  if (entry === null || entry.armed) return;
  if (!event.dataTransfer?.types.includes(PANEL_LINK_DRAG_TYPE)) return;
  entry.armed = true;
  markArmed(true);
  notify();
};

// Deferred: the window sees a drop before the panel does, and the panel must still claim it.
const onDragFinished = () => {
  const token = entry?.token;
  if (token !== undefined) setTimeout(() => clear(token), 0);
};

// A running drag fires no pointer events, so one means the drag ended without a dragend here.
const onPointer = () => clear();

const LISTENERS = [
  ["dragenter", onDragOver],
  ["dragover", onDragOver],
  ["drop", onDragFinished],
  ["dragend", onDragFinished],
  ["pointerdown", onPointer],
  ["pointermove", onPointer],
] as const;

function listen(on: boolean) {
  for (const [type, listener] of LISTENERS) {
    if (on) window.addEventListener(type, listener as EventListener, true);
    else window.removeEventListener(type, listener as EventListener, true);
  }
}

function clear(token?: number) {
  if (entry === null || (token !== undefined && entry.token !== token)) return;
  entry = null;
  listen(false);
  markArmed(false);
  notify();
}

/** Call from a source's dragstart. Keeps the data the source set, so other drop targets are unchanged. */
export function startPanelLinkDrag(event: DragStart, link: PanelLink | null): void {
  clear();
  if (link === null || event.dataTransfer === null || isTextSelectionDrag(event)) return;
  event.dataTransfer.setData(PANEL_LINK_DRAG_TYPE, "1");
  entry = { token: ++nextToken, panelKey: scopedThreadKey(link.panelRef), link, armed: false };
  listen(true);
}

/**
 * For a chip whose only drag meaning is the panel: drops the data the browser added (a router
 * link's URL) and carries only the marker. No link cancels the drag, as before it was draggable.
 */
export function startPanelOnlyDrag(event: DragStart, link: PanelLink | null): void {
  if (isTextSelectionDrag(event)) {
    clear();
    return;
  }
  if (link === null || event.dataTransfer === null) {
    clear();
    event.preventDefault();
    return;
  }
  event.dataTransfer.clearData();
  startPanelLinkDrag(event, link);
}

function subscribe(subscriber: () => void) {
  subscribers.add(subscriber);
  return () => {
    subscribers.delete(subscriber);
  };
}

/** True while a link drag that opens in `panelRef`'s panel is past its start. */
export function useOwnedPanelLinkDrag(panelRef: ScopedThreadRef): boolean {
  const panelKey = scopedThreadKey(panelRef);
  return useSyncExternalStore(
    subscribe,
    () => entry !== null && entry.armed && entry.panelKey === panelKey,
  );
}

/** The dropped link when it opens in `panelRef`'s panel, else null. Call inside the drop event. */
export function claimPanelLinkDrop(
  panelRef: ScopedThreadRef,
  dataTransfer: DataTransfer | null,
): PanelLink | null {
  if (entry === null || !dataTransfer?.types.includes(PANEL_LINK_DRAG_TYPE)) return null;
  if (entry.panelKey !== scopedThreadKey(panelRef)) return null;
  const { link } = entry;
  clear();
  return link;
}
