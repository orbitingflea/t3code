import {
  previewStreamModifiers,
  type PreviewStreamControl,
  type PreviewStreamInput,
  type PreviewStreamMouseButton,
} from "@t3tools/client-runtime/preview/server-browser-stream";

import type { MirrorDocumentHandle } from "./mirrorDocument";

const CONTROL_KEYS = new Set([
  "Enter",
  "Tab",
  "Escape",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Backspace",
  "Delete",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

const SCROLL_THROTTLE_MS = 80;
const SCROLL_SETTLE_MS = 140;
const HOVER_THROTTLE_MS = 70;
const SERVER_SCROLL_SUPPRESS_MS = 260;
const LOCAL_INPUT_ECHO_GUARD_MS = 450;

export interface MirrorInputBindingOptions {
  readonly doc: Document;
  readonly win: Window;
  readonly clientId: string;
  readonly getDocument: () => MirrorDocumentHandle | null;
  readonly getControl: () => PreviewStreamControl | null;
  readonly send: (input: PreviewStreamInput) => boolean;
  readonly onPlaceholderInteract: () => void;
}

export interface MirrorInputBinding {
  readonly isFocusedNode: (id: number) => boolean;
  readonly markServerScroll: (target: Node | null) => void;
  readonly dispose: () => void;
}

const mouseButtonOf = (button: number): PreviewStreamMouseButton =>
  button === 0 ? "left" : button === 1 ? "middle" : button === 2 ? "right" : "none";

// Events inside the srcdoc mirror iframe belong to the iframe's realm, so cross-window
// `instanceof Node` / `instanceof Element` against the parent window always returns false.
function asDomNode(target: EventTarget | null): Node | null {
  if (target === null || typeof target !== "object") return null;
  return "nodeType" in target && typeof (target as { nodeType: unknown }).nodeType === "number"
    ? (target as Node)
    : null;
}

function asDomElement(target: EventTarget | null): Element | null {
  const node = asDomNode(target);
  return node !== null && node.nodeType === 1 ? (node as Element) : null;
}

function getEventComposedPath(event: Event): ReadonlyArray<EventTarget> {
  if (typeof event.composedPath === "function") {
    const path = event.composedPath();
    if (path.length > 0) return path;
  }
  const fallback: EventTarget[] = [];
  let cursor = asDomNode(event.target);
  while (cursor) {
    fallback.push(cursor);
    if (cursor.parentNode) {
      cursor = cursor.parentNode;
    } else if (cursor.nodeType === 11) {
      cursor = (cursor as ShadowRoot).host;
    } else {
      break;
    }
  }
  return fallback;
}

function getEventOriginNode(event: Event): Node | null {
  const path = getEventComposedPath(event);
  for (let i = 0; i < path.length; i += 1) {
    const node = asDomNode(path[i] ?? null);
    if (node) return node;
  }
  return asDomNode(event.target);
}

function getEventOriginElement(event: Event): Element | null {
  const path = getEventComposedPath(event);
  for (let i = 0; i < path.length; i += 1) {
    const el = asDomElement(path[i] ?? null);
    if (el) return el;
  }
  const node = asDomNode(event.target);
  if (node === null) return null;
  return node.nodeType === 1 ? (node as Element) : node.parentElement;
}

function closestInEventPath(event: Event, selector: string): Element | null {
  const path = getEventComposedPath(event);
  for (let i = 0; i < path.length; i += 1) {
    const el = asDomElement(path[i] ?? null);
    if (el && el.matches(selector)) return el;
  }
  return null;
}

function getDeepActiveElement(doc: Document): Element | null {
  let active = doc.activeElement;
  while (active) {
    const next = active.shadowRoot?.activeElement ?? null;
    if (!next || next === active) break;
    active = next;
  }
  return active;
}

interface NodeHit {
  readonly node: number;
  readonly rectIndex: number;
  readonly fx: number;
  readonly fy: number;
}

function findNodeHit(
  event: Event,
  clientX: number,
  clientY: number,
  docHandle: MirrorDocumentHandle,
): NodeHit | null {
  const path = getEventComposedPath(event);
  let id: number | undefined;
  let el: Element | null = null;

  for (let i = 0; i < path.length; i += 1) {
    const candidate = asDomNode(path[i] ?? null);
    if (!candidate || (candidate.nodeType !== 1 && candidate.nodeType !== 3)) continue;
    const candidateId = docHandle.getNodeId(candidate);
    if (candidateId !== undefined) {
      const candidateEl =
        candidate.nodeType === 1 ? (candidate as Element) : candidate.parentElement;
      if (candidateEl) {
        id = candidateId;
        el = candidateEl;
        break;
      }
    }
  }

  if (id === undefined || !el) return null;

  const rawRects = el.getClientRects();
  const nonEmpty: DOMRect[] = [];
  for (let i = 0; i < rawRects.length; i += 1) {
    const r = rawRects[i]!;
    if (r.width > 0 && r.height > 0) nonEmpty.push(r);
  }

  let rectIndex = 0;
  let chosen: DOMRect;
  if (nonEmpty.length === 0) {
    chosen = el.getBoundingClientRect();
  } else {
    let bestIdx = 0;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < nonEmpty.length; i += 1) {
      const r = nonEmpty[i]!;
      const dx = clientX < r.left ? r.left - clientX : clientX > r.right ? clientX - r.right : 0;
      const dy = clientY < r.top ? r.top - clientY : clientY > r.bottom ? clientY - r.bottom : 0;
      const dist = dx * dx + dy * dy;
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
        if (dist === 0) break;
      }
    }
    rectIndex = bestIdx;
    chosen = nonEmpty[bestIdx]!;
  }

  const fx =
    chosen.width > 0 ? Math.min(1, Math.max(0, (clientX - chosen.left) / chosen.width)) : 0.5;
  const fy =
    chosen.height > 0 ? Math.min(1, Math.max(0, (clientY - chosen.top) / chosen.height)) : 0.5;
  return { node: id, rectIndex, fx, fy };
}

function canScrollInDirection(
  event: Event,
  doc: Document,
  win: Window,
  deltaX: number,
  deltaY: number,
): boolean {
  const canScrollAxis = (pos: number, size: number, client: number, delta: number): boolean => {
    if (Math.abs(delta) < 0.5) return false;
    if (size <= client + 1) return false;
    if (delta > 0) return pos < size - client - 1;
    return pos > 1;
  };

  const path = getEventComposedPath(event);
  for (let i = 0; i < path.length; i += 1) {
    const cur = asDomElement(path[i] ?? null);
    if (!cur || cur === doc.documentElement || cur === doc.body) continue;
    const style = win.getComputedStyle(cur);
    const oy = style.overflowY;
    const ox = style.overflowX;
    if (
      (oy === "auto" || oy === "scroll" || oy === "overlay") &&
      canScrollAxis(cur.scrollTop, cur.scrollHeight, cur.clientHeight, deltaY)
    ) {
      return true;
    }
    if (
      (ox === "auto" || ox === "scroll" || ox === "overlay") &&
      canScrollAxis(cur.scrollLeft, cur.scrollWidth, cur.clientWidth, deltaX)
    ) {
      return true;
    }
  }

  const root = doc.scrollingElement ?? doc.documentElement;
  if (!root) return false;
  return (
    canScrollAxis(root.scrollTop, root.scrollHeight, win.innerHeight, deltaY) ||
    canScrollAxis(root.scrollLeft, root.scrollWidth, win.innerWidth, deltaX)
  );
}

function isPlaceholderTarget(event: Event): boolean {
  const path = getEventComposedPath(event);
  for (let i = 0; i < path.length; i += 1) {
    const el = asDomElement(path[i] ?? null);
    if (!el) continue;
    if (el.hasAttribute("data-dm-placeholder")) return true;
    const tag = el.tagName.toUpperCase();
    if (tag === "VIDEO") return true;
    if (tag === "CANVAS") {
      const rect = el.getBoundingClientRect();
      if (rect.width >= 120 && rect.height >= 80) return true;
    }
  }
  return false;
}

export function bindMirrorInput(options: MirrorInputBindingOptions): MirrorInputBinding {
  const { doc, win, clientId, getDocument, getControl, send, onPlaceholderInteract } = options;

  const hasControl = () => getControl()?.controller === "you";

  const pendingScrolls = new Map<number, { left: number; top: number }>();
  let scrollFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let scrollSettleTimer: ReturnType<typeof setTimeout> | null = null;
  const suppressedScrolls = new WeakMap<object, number>();
  const windowScrollKey = {};

  let lastMoveSent = 0;
  let downInfo: { x: number; y: number; button: number; hit: NodeHit | null } | null = null;
  let composing = false;
  let activeLocalInputId = 0;
  let lastLocalInputAt = 0;
  let recentSelectSync: { readonly el: Element; readonly selectedIndex: number } | null = null;

  const flushScrolls = () => {
    if (scrollFlushTimer !== null) {
      clearTimeout(scrollFlushTimer);
      scrollFlushTimer = null;
    }
    if (scrollSettleTimer !== null) {
      clearTimeout(scrollSettleTimer);
      scrollSettleTimer = null;
    }
    if (!hasControl()) {
      pendingScrolls.clear();
      return;
    }
    for (const [node, pos] of pendingScrolls.entries()) {
      send({
        type: "mirror",
        op: { k: "scroll", node, left: pos.left, top: pos.top, origin: clientId },
      });
    }
    pendingScrolls.clear();
  };

  const recordScroll = (target: Node | null) => {
    const suppressKey =
      target && target !== doc && target !== doc.documentElement ? target : windowScrollKey;
    const suppressedAt = suppressedScrolls.get(suppressKey);
    if (
      suppressedAt !== undefined &&
      performance.now() - suppressedAt < SERVER_SCROLL_SUPPRESS_MS
    ) {
      return;
    }
    if (!hasControl()) return;

    const docHandle = getDocument();
    if (!docHandle) return;
    const isWin =
      !target || target === doc || target === doc.documentElement || target === doc.body;
    const nodeId = isWin ? 0 : (docHandle.getNodeId(target) ?? -1);
    if (nodeId < 0) return;

    const left = isWin ? Math.round(win.scrollX) : Math.round((target as Element).scrollLeft);
    const top = isWin ? Math.round(win.scrollY) : Math.round((target as Element).scrollTop);
    pendingScrolls.set(nodeId, { left, top });

    if (scrollFlushTimer === null) {
      scrollFlushTimer = setTimeout(flushScrolls, SCROLL_THROTTLE_MS);
    }
    if (scrollSettleTimer !== null) clearTimeout(scrollSettleTimer);
    scrollSettleTimer = setTimeout(flushScrolls, SCROLL_SETTLE_MS);
  };

  const onWindowScroll = () => recordScroll(null);
  const onDocScroll = (event: Event) => {
    const origin = getEventOriginNode(event);
    if (origin && origin !== doc) {
      recordScroll(origin);
    }
  };

  const onWheel = (event: WheelEvent) => {
    if (!hasControl()) return;
    if (canScrollInDirection(event, doc, win, event.deltaX, event.deltaY)) return;
    const docHandle = getDocument();
    if (!docHandle) return;
    const hit = findNodeHit(event, event.clientX, event.clientY, docHandle);
    if (!hit) return;
    send({
      type: "mirror",
      op: {
        k: "wheel",
        node: hit.node,
        rectIndex: hit.rectIndex,
        fx: hit.fx,
        fy: hit.fy,
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        modifiers: previewStreamModifiers(event),
      },
    });
  };

  const onMouseMove = (event: MouseEvent) => {
    if (!hasControl()) return;
    const now = performance.now();
    if (now - lastMoveSent < HOVER_THROTTLE_MS) return;
    lastMoveSent = now;
    const docHandle = getDocument();
    if (!docHandle) return;
    const hit = findNodeHit(event, event.clientX, event.clientY, docHandle);
    if (!hit) return;
    send({
      type: "mirror",
      op: {
        k: "pointer",
        action: "move",
        node: hit.node,
        rectIndex: hit.rectIndex,
        fx: hit.fx,
        fy: hit.fy,
        button: "none",
        buttons: 0,
        clickCount: 0,
        modifiers: previewStreamModifiers(event),
      },
    });
  };

  const onMouseDown = (event: MouseEvent) => {
    if (!hasControl()) {
      if (closestInEventPath(event, "select, option")) {
        event.preventDefault();
      }
      return;
    }

    if (isPlaceholderTarget(event)) {
      onPlaceholderInteract();
      return;
    }

    const docHandle = getDocument();
    if (!docHandle) return;
    const hit = findNodeHit(event, event.clientX, event.clientY, docHandle);
    downInfo = { x: event.clientX, y: event.clientY, button: event.button, hit };

    const targetEl = getEventOriginElement(event);
    const targetTag = targetEl?.tagName.toUpperCase();
    const focusTarget =
      targetEl && (targetTag === "INPUT" || targetTag === "TEXTAREA")
        ? targetEl
        : closestInEventPath(event, "[data-dm-rich-editor]");
    if (focusTarget) {
      const tag = focusTarget.tagName.toUpperCase();
      const isFile =
        tag === "INPUT" && (focusTarget as HTMLInputElement).type.toLowerCase() === "file";
      if (!isFile) {
        const tid = docHandle.getNodeId(focusTarget);
        if (tid !== undefined) {
          send({ type: "mirror", op: { k: "focus", node: tid } });
        }
      }
    }
  };

  const onMouseUp = (event: MouseEvent) => {
    const prev = downInfo;
    downInfo = null;
    if (!hasControl()) return;

    if (closestInEventPath(event, "select, option")) return;

    const dist = prev ? Math.hypot(event.clientX - prev.x, event.clientY - prev.y) : 0;
    const selText = win.getSelection?.()?.toString() ?? "";
    if (dist > 5 && selText.length > 0) return;

    const docHandle = getDocument();
    if (!docHandle) return;
    const hit = prev?.hit ?? findNodeHit(event, event.clientX, event.clientY, docHandle);
    if (!hit) return;

    const button = mouseButtonOf(event.button);
    const modifiers = previewStreamModifiers(event);
    const clickCount = Math.max(1, event.detail || 1);

    if (pendingScrolls.size > 0) flushScrolls();

    send({
      type: "mirror",
      op: {
        k: "pointer",
        action: "down",
        node: hit.node,
        rectIndex: hit.rectIndex,
        fx: hit.fx,
        fy: hit.fy,
        button,
        buttons: button === "left" ? 1 : button === "right" ? 2 : button === "middle" ? 4 : 0,
        clickCount,
        modifiers,
      },
    });
    send({
      type: "mirror",
      op: {
        k: "pointer",
        action: "up",
        node: hit.node,
        rectIndex: hit.rectIndex,
        fx: hit.fx,
        fy: hit.fy,
        button,
        buttons: 0,
        clickCount,
        modifiers,
      },
    });
  };

  const onClick = (event: MouseEvent) => {
    if (closestInEventPath(event, "a, area")) {
      event.preventDefault();
    }
    const submitBtn = closestInEventPath(
      event,
      "button, input[type='submit'], input[type='image']",
    );
    if (submitBtn && (submitBtn as HTMLButtonElement).form) {
      event.preventDefault();
    }
    if (closestInEventPath(event, "input[type='file']")) {
      // Prevent disconnected local OS file dialog; server click triggers upstream fileChooser UI.
      event.preventDefault();
    }
    if (!hasControl()) {
      if (closestInEventPath(event, "input[type='checkbox'], input[type='radio'], label")) {
        event.preventDefault();
      }
    }
  };

  const onAuxClick = (event: MouseEvent) => {
    if (closestInEventPath(event, "a, area")) {
      event.preventDefault();
    }
  };

  const onSubmit = (event: Event) => {
    event.preventDefault();
  };

  const onBeforeInput = (event: Event) => {
    if (!hasControl()) {
      event.preventDefault();
    }
  };

  const syncFieldValue = (el: Element) => {
    const docHandle = getDocument();
    if (!docHandle) return;
    const tid = docHandle.getNodeId(el);
    if (tid === undefined) return;
    activeLocalInputId = tid;
    lastLocalInputAt = performance.now();

    const tag = el.tagName.toUpperCase();
    if (tag === "INPUT") {
      const inputEl = el as HTMLInputElement;
      const type = inputEl.type.toLowerCase();
      if (type === "checkbox" || type === "radio") {
        send({ type: "mirror", op: { k: "value", node: tid, checked: inputEl.checked } });
      } else if (type !== "file") {
        send({
          type: "mirror",
          op: {
            k: "value",
            node: tid,
            value: inputEl.value,
            ...(typeof inputEl.selectionStart === "number"
              ? { selStart: inputEl.selectionStart }
              : {}),
            ...(typeof inputEl.selectionEnd === "number" ? { selEnd: inputEl.selectionEnd } : {}),
          },
        });
      }
    } else if (tag === "TEXTAREA") {
      const ta = el as HTMLTextAreaElement;
      send({
        type: "mirror",
        op: {
          k: "value",
          node: tid,
          value: ta.value,
          selStart: ta.selectionStart,
          selEnd: ta.selectionEnd,
        },
      });
    } else if (tag === "SELECT") {
      const selectedIndex = (el as HTMLSelectElement).selectedIndex;
      recentSelectSync = { el, selectedIndex };
      queueMicrotask(() => {
        if (recentSelectSync?.el === el) recentSelectSync = null;
      });
      send({
        type: "mirror",
        op: { k: "value", node: tid, selectedIndex },
      });
    }
  };

  const onCompositionStart = () => {
    composing = true;
  };

  const onCompositionEnd = (event: CompositionEvent) => {
    composing = false;
    if (!hasControl()) return;
    const targetEl = getEventOriginElement(event);
    if (targetEl) {
      syncFieldValue(targetEl);
    }
  };

  const onInput = (event: Event) => {
    if (!hasControl()) return;
    if (composing) return;
    const targetEl = getEventOriginElement(event);
    if (targetEl) {
      syncFieldValue(targetEl);
    }
  };

  const onChange = (event: Event) => {
    const targetEl = getEventOriginElement(event);
    if (!targetEl) return;
    if (!hasControl()) {
      event.preventDefault();
      return;
    }
    const docHandle = getDocument();
    if (!docHandle) return;
    const tid = docHandle.getNodeId(targetEl);
    if (tid === undefined) return;
    const tag = targetEl.tagName.toUpperCase();
    if (tag === "SELECT") {
      const selectedIndex = (targetEl as HTMLSelectElement).selectedIndex;
      if (recentSelectSync?.el === targetEl && recentSelectSync.selectedIndex === selectedIndex) {
        return;
      }
      send({
        type: "mirror",
        op: { k: "value", node: tid, selectedIndex },
      });
    } else if (tag === "INPUT") {
      const inputEl = targetEl as HTMLInputElement;
      const type = inputEl.type.toLowerCase();
      if (type === "checkbox" || type === "radio") {
        send({ type: "mirror", op: { k: "value", node: tid, checked: inputEl.checked } });
      }
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const shortcut = event.ctrlKey || event.metaKey;
    const active = getDeepActiveElement(doc);
    const isNativeField =
      active !== null &&
      (active.tagName.toUpperCase() === "INPUT" ||
        active.tagName.toUpperCase() === "TEXTAREA" ||
        active.tagName.toUpperCase() === "SELECT");

    // Native clipboard copy stays local with 0ms latency when text is selected.
    if (shortcut && event.key.toLowerCase() === "c" && !event.altKey) {
      const hasSelection = (win.getSelection?.()?.toString().length ?? 0) > 0;
      if (hasSelection || isNativeField) return;
    }

    if (!hasControl()) {
      if (isNativeField && !shortcut) {
        event.preventDefault();
      }
      return;
    }

    if (
      composing ||
      event.isComposing ||
      event.keyCode === 229 ||
      event.key === "Process" ||
      event.key === "Unidentified"
    ) {
      return;
    }

    if (event.key === "Escape" && event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      if (active && typeof (active as HTMLElement).blur === "function") {
        (active as HTMLElement).blur();
      }
      return;
    }

    if (isNativeField) {
      const docHandle = getDocument();
      const tid = docHandle && active ? docHandle.getNodeId(active) : undefined;
      if (tid !== undefined) {
        activeLocalInputId = tid;
        lastLocalInputAt = performance.now();
      }
      if (!CONTROL_KEYS.has(event.key) && !shortcut) return;
      if (event.key === "Enter" && active.tagName.toUpperCase() === "INPUT") {
        event.preventDefault();
      }
    }

    const text = shortcut
      ? undefined
      : [...event.key].length === 1
        ? event.key
        : event.key === "Enter"
          ? "\r"
          : undefined;

    send({
      type: "key",
      action: "down",
      key: event.key,
      code: event.code,
      keyCode: event.keyCode,
      ...(text !== undefined ? { text } : {}),
      modifiers: previewStreamModifiers(event),
    });
  };

  const onKeyUp = (event: KeyboardEvent) => {
    if (!hasControl() || composing || event.isComposing) return;
    const shortcut = event.ctrlKey || event.metaKey;
    const active = getDeepActiveElement(doc);
    const isNativeField =
      active !== null &&
      (active.tagName.toUpperCase() === "INPUT" ||
        active.tagName.toUpperCase() === "TEXTAREA" ||
        active.tagName.toUpperCase() === "SELECT");
    if (isNativeField && !CONTROL_KEYS.has(event.key) && !shortcut) return;

    send({
      type: "key",
      action: "up",
      key: event.key,
      code: event.code,
      keyCode: event.keyCode,
      modifiers: previewStreamModifiers(event),
    });
  };

  win.addEventListener("scroll", onWindowScroll, { passive: true });
  doc.addEventListener("scroll", onDocScroll, { capture: true, passive: true });
  win.addEventListener("wheel", onWheel, { passive: true });
  doc.addEventListener("mousemove", onMouseMove, true);
  doc.addEventListener("mousedown", onMouseDown, true);
  doc.addEventListener("mouseup", onMouseUp, true);
  doc.addEventListener("click", onClick, true);
  doc.addEventListener("auxclick", onAuxClick, true);
  doc.addEventListener("submit", onSubmit, true);
  doc.addEventListener("beforeinput", onBeforeInput, true);
  doc.addEventListener("compositionstart", onCompositionStart, true);
  doc.addEventListener("compositionend", onCompositionEnd, true);
  doc.addEventListener("input", onInput, true);
  doc.addEventListener("change", onChange, true);
  doc.addEventListener("keydown", onKeyDown, true);
  doc.addEventListener("keyup", onKeyUp, true);

  return {
    isFocusedNode: (id) => {
      const docHandle = getDocument();
      const active = getDeepActiveElement(doc);
      if (docHandle && active && docHandle.getNodeId(active) === id) {
        return true;
      }
      return (
        id === activeLocalInputId &&
        performance.now() - lastLocalInputAt < LOCAL_INPUT_ECHO_GUARD_MS
      );
    },
    markServerScroll: (target) => {
      suppressedScrolls.set(target ?? windowScrollKey, performance.now());
    },
    dispose: () => {
      if (scrollFlushTimer !== null) clearTimeout(scrollFlushTimer);
      if (scrollSettleTimer !== null) clearTimeout(scrollSettleTimer);
      pendingScrolls.clear();
      try {
        win.removeEventListener("scroll", onWindowScroll);
        win.removeEventListener("wheel", onWheel);
      } catch {
        // WindowProxy throws SecurityError if the iframe navigated cross-origin before dispose.
      }
      try {
        doc.removeEventListener("scroll", onDocScroll, true);
        doc.removeEventListener("mousemove", onMouseMove, true);
        doc.removeEventListener("mousedown", onMouseDown, true);
        doc.removeEventListener("mouseup", onMouseUp, true);
        doc.removeEventListener("click", onClick, true);
        doc.removeEventListener("auxclick", onAuxClick, true);
        doc.removeEventListener("submit", onSubmit, true);
        doc.removeEventListener("beforeinput", onBeforeInput, true);
        doc.removeEventListener("compositionstart", onCompositionStart, true);
        doc.removeEventListener("compositionend", onCompositionEnd, true);
        doc.removeEventListener("input", onInput, true);
        doc.removeEventListener("change", onChange, true);
        doc.removeEventListener("keydown", onKeyDown, true);
        doc.removeEventListener("keyup", onKeyUp, true);
      } catch {
        // Ignore teardown failures on detached documents.
      }
    },
  };
}
