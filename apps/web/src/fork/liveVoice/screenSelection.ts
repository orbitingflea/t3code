import type {
  LiveVoiceSelectionObserver,
  LiveVoiceTarget,
} from "@t3tools/client-runtime/fork/live-voice-session";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { useThreadPopoutStore } from "../../threadPopoutStore";
import { windowTimelineEnvironmentId } from "./chatScreen";

/** Long enough for a double or triple click to count as one selection. */
const SETTLE_MS = 300;

type ReadSelection = () => string;

interface RegisteredTerminal {
  readonly read: ReadSelection;
  readonly environmentId?: EnvironmentId | undefined;
}

const terminals = new Map<object, RegisteredTerminal>();
let onTerminalSelection: ((terminal: object, entry: RegisteredTerminal | null) => void) | null =
  null;

/**
 * Terminals draw their own selection, which the page's selection events leave out. Pass null when
 * the terminal closes.
 */
export function notifyTerminalSelection(
  terminal: object,
  read: ReadSelection | null,
  environmentId?: EnvironmentId,
): void {
  if (read === null) {
    terminals.delete(terminal);
    onTerminalSelection?.(terminal, null);
    return;
  }
  const entry: RegisteredTerminal = { read, environmentId };
  terminals.set(terminal, entry);
  onTerminalSelection?.(terminal, entry);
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

/** Follows what the user selects in this environment's windows and terminals. */
export function observeScreenSelection<Target extends LiveVoiceTarget = LiveVoiceTarget>(
  record: (source: object, text: string, atMs: number) => void,
  target?: Pick<Target, "environmentId">,
): LiveVoiceSelectionObserver<Target> {
  const changed = new Map<object, { readonly read: ReadSelection; readonly at: number }>();
  const watched = new Map<Window, () => void>();
  const activeTerminals = new Set<object>();
  const pressed = new Set<object>();
  let currentEnvironmentId = target?.environmentId;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const matchesEnvironment = (environmentId: EnvironmentId | null | undefined) =>
    currentEnvironmentId === undefined ||
    environmentId === undefined ||
    environmentId === null ||
    environmentId === currentEnvironmentId;

  const readMainWindow = () =>
    matchesEnvironment(windowTimelineEnvironmentId(window)) ? readWindowSelection(window) : "";

  const clearSource = (source: object) => {
    changed.delete(source);
    record(source, "", Date.now());
  };

  const flush = () => {
    clearTimeout(timer);
    for (const [source, { read, at }] of changed) {
      if (pressed.has(source)) continue;
      changed.delete(source);
      record(source, read(), at);
    }
  };
  const settle = () => {
    clearTimeout(timer);
    timer = setTimeout(flush, SETTLE_MS);
  };
  const change = (source: object, read: ReadSelection) => {
    changed.delete(source);
    changed.set(source, { read, at: Date.now() });
    settle();
  };

  const watch = (view: Window) => {
    const read = view === window ? readMainWindow : () => readWindowSelection(view);
    const onChange = () => change(view, read);
    const onPress = () => {
      pressed.add(view);
    };
    const onRelease = () => {
      pressed.delete(view);
      settle();
    };
    view.document.addEventListener("selectionchange", onChange);
    view.addEventListener("pointerdown", onPress, true);
    view.addEventListener("pointerup", onRelease, true);
    view.addEventListener("pointercancel", onRelease, true);
    view.addEventListener("blur", onRelease);
    watched.set(view, () => {
      pressed.delete(view);
      view.document.removeEventListener("selectionchange", onChange);
      view.removeEventListener("pointerdown", onPress, true);
      view.removeEventListener("pointerup", onRelease, true);
      view.removeEventListener("pointercancel", onRelease, true);
      view.removeEventListener("blur", onRelease);
    });
    onChange();
  };
  const syncWindows = () => {
    const views = new Set<Window>([window]);
    for (const popout of useThreadPopoutStore.getState().popouts) {
      if (matchesEnvironment(popout.threadRef.environmentId)) {
        views.add(popout.window);
      }
    }
    for (const [view, unwatch] of watched) {
      if (views.has(view)) continue;
      unwatch();
      watched.delete(view);
      clearSource(view);
    }
    for (const view of views) if (!watched.has(view)) watch(view);
  };
  const syncTerminals = () => {
    for (const terminal of activeTerminals) {
      const entry = terminals.get(terminal);
      if (entry && matchesEnvironment(entry.environmentId)) continue;
      activeTerminals.delete(terminal);
      clearSource(terminal);
    }
    for (const [terminal, entry] of terminals) {
      if (!matchesEnvironment(entry.environmentId) || activeTerminals.has(terminal)) continue;
      activeTerminals.add(terminal);
      change(terminal, entry.read);
    }
  };

  syncTerminals();
  syncWindows();
  flush();
  const unsubscribePopouts = useThreadPopoutStore.subscribe(syncWindows);
  onTerminalSelection = (terminal, entry) => {
    if (entry !== null && matchesEnvironment(entry.environmentId)) {
      activeTerminals.add(terminal);
      change(terminal, entry.read);
      return;
    }
    if (activeTerminals.delete(terminal)) {
      clearSource(terminal);
    }
  };
  return {
    flush,
    setTarget: (next) => {
      if (next.environmentId === currentEnvironmentId) return;
      currentEnvironmentId = next.environmentId;
      syncWindows();
      clearSource(window);
      if (matchesEnvironment(windowTimelineEnvironmentId(window))) {
        change(window, readMainWindow);
      }
      syncTerminals();
      flush();
    },
    stop: () => {
      clearTimeout(timer);
      unsubscribePopouts();
      onTerminalSelection = null;
      for (const unwatch of watched.values()) unwatch();
    },
  };
}
