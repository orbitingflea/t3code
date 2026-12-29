import { SELECTION_METHOD } from "./protocol.ts";

if (window.parent !== window || window.ReactNativeWebView) {
  let frameId = 0;
  let shown = false;
  let selecting = false;
  let selectionChanged = false;
  let release = null;
  function scheduleReport() {
    if (!frameId) frameId = requestAnimationFrame(report);
  }
  function report() {
    frameId = 0;
    const releasePoint = release;
    release = null;
    const selection = document.getSelection();
    const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
    const text =
      range &&
      !document.activeElement?.matches("input,textarea") &&
      !document.activeElement?.isContentEditable
        ? selection.toString().trim().slice(0, 8001)
        : "";
    const rect = text ? range.getBoundingClientRect() : null;
    send(text, rect, false, text ? releasePoint : null);
  }
  function send(text, rect, scrolled = false, releasePoint = null) {
    // The host keeps its menu open on other empty reports while the menu has the focus.
    shown = !!text || (shown && !scrolled);
    const params = {
      text,
      left: rect?.left ?? 0,
      right: rect?.right ?? 0,
      top: rect?.top ?? 0,
      bottom: rect?.bottom ?? 0,
      scrolled,
    };
    if (releasePoint) {
      params.releaseX = releasePoint.x;
      params.releaseY = releasePoint.y;
    }
    const message = {
      jsonrpc: "2.0",
      method: SELECTION_METHOD,
      params,
    };
    if (window.parent !== window) window.parent.postMessage(message, "*");
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- React Native accepts a single serialized message.
    else window.ReactNativeWebView.postMessage(JSON.stringify(message));
  }
  function dismiss(scrolled) {
    if (frameId) {
      cancelAnimationFrame(frameId);
      frameId = 0;
    }
    if (!scrolled) {
      selecting = false;
      selectionChanged = false;
    }
    release = null;
    if (shown) send("", null, scrolled);
  }
  // Neither leaving the frame nor scrolling a nested panel changes the selected range.
  window.addEventListener("blur", () => dismiss(false));
  document.addEventListener("scroll", () => dismiss(true), true);
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (!event.isPrimary) return;
      selecting = event.pointerType !== "touch" && event.button === 0;
      selectionChanged = false;
      release = null;
    },
    true,
  );
  window.addEventListener(
    "mouseup",
    (event) => {
      if (event.button !== 0 || !selecting) return;
      selecting = false;
      const changed = selectionChanged;
      selectionChanged = false;
      if (!changed && event.detail <= 1) return;
      release = { x: event.clientX, y: event.clientY };
      if (changed) scheduleReport();
    },
    true,
  );
  window.addEventListener(
    "keydown",
    (event) => {
      release = null;
      if (event.key === "Escape" && !event.isComposing) dismiss(false);
    },
    true,
  );
  document.addEventListener("selectionchange", () => {
    if (selecting) selectionChanged = true;
    scheduleReport();
  });
}
