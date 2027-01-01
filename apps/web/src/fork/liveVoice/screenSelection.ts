import type { LiveVoiceSelectionObserver } from "@t3tools/client-runtime/fork/live-voice-session";

import {
  presentedVoiceOwnerWindows,
  subscribeVoiceOwnerPresentation,
} from "../../speech/voiceInputSession";

/** Long enough for a double or triple click to count as one selection. */
const SETTLE_MS = 300;

type ReadSelection = () => string;

const terminals = new Map<object, ReadSelection>();
let onTerminalSelection: ((terminal: object, read: ReadSelection) => void) | null = null;

/**
 * Terminals draw their own selection, which the page's selection events leave out. Pass null when
 * the terminal closes.
 */
export function notifyTerminalSelection(terminal: object, read: ReadSelection | null): void {
  if (read === null) terminals.delete(terminal);
  else terminals.set(terminal, read);
  onTerminalSelection?.(terminal, read ?? (() => ""));
}

function isEditableNode(node: Node | null): boolean {
  const element = node?.nodeType === Node.ELEMENT_NODE ? (node as Element) : node?.parentElement;
  return (
    element?.closest("textarea, input, [contenteditable]:not([contenteditable='false' i])") != null
  );
}

/** What is selected in a window's page, in any panel, except in a text the user is writing. */
function readWindowSelection(view: Window): string {
  const selection = view.getSelection();
  if (!selection) return "";
  if (isEditableNode(selection.anchorNode) || isEditableNode(selection.focusNode)) return "";
  // A selection in a text field, or in a panel with its own tree, is reported as collapsed.
  if (selection.isCollapsed && isEditableNode(view.document.activeElement)) return "";
  return selection.toString();
}

/** Follows what the user selects in this page, its thread pop-outs and its terminals. */
export function observeScreenSelection(
  record: (text: string | undefined, atMs: number) => void,
): LiveVoiceSelectionObserver {
  const selected = new Map<object, string>();
  const changed = new Map<object, ReadSelection>();
  const watched = new Map<Window, () => void>();
  let changedAt = 0;
  let pressed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const flush = () => {
    clearTimeout(timer);
    if (pressed || changed.size === 0) return;
    for (const [source, read] of changed) {
      const text = read();
      selected.delete(source);
      if (text.trim() !== "") selected.set(source, text);
    }
    changed.clear();
    record([...selected.values()].at(-1), changedAt);
  };
  const settle = () => {
    clearTimeout(timer);
    timer = setTimeout(flush, SETTLE_MS);
  };
  const change = (source: object, read: ReadSelection) => {
    changed.delete(source);
    changed.set(source, read);
    changedAt = Date.now();
    settle();
  };

  const watch = (view: Window) => {
    const read = () => readWindowSelection(view);
    const onChange = () => change(view, read);
    const onPress = () => {
      pressed = true;
    };
    const onRelease = () => {
      pressed = false;
      settle();
    };
    view.document.addEventListener("selectionchange", onChange);
    view.addEventListener("pointerdown", onPress, true);
    view.addEventListener("pointerup", onRelease, true);
    view.addEventListener("pointercancel", onRelease, true);
    view.addEventListener("blur", onRelease);
    watched.set(view, () => {
      view.document.removeEventListener("selectionchange", onChange);
      view.removeEventListener("pointerdown", onPress, true);
      view.removeEventListener("pointerup", onRelease, true);
      view.removeEventListener("pointercancel", onRelease, true);
      view.removeEventListener("blur", onRelease);
    });
    onChange();
  };
  const syncWindows = () => {
    const views = presentedVoiceOwnerWindows().add(window);
    for (const [view, unwatch] of watched) {
      if (views.has(view)) continue;
      unwatch();
      watched.delete(view);
      change(view, () => "");
    }
    for (const view of views) if (!watched.has(view)) watch(view);
  };

  for (const [terminal, read] of terminals) change(terminal, read);
  syncWindows();
  flush();
  const unsubscribe = subscribeVoiceOwnerPresentation(syncWindows);
  onTerminalSelection = change;
  return {
    flush,
    stop: () => {
      clearTimeout(timer);
      unsubscribe();
      onTerminalSelection = null;
      for (const unwatch of watched.values()) unwatch();
    },
  };
}
