import { Extension, type Editor } from "@tiptap/core";
import { isHistoryTransaction } from "@tiptap/pm/history";
import { Fragment, Slice, type Mark, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import {
  Plugin,
  PluginKey,
  Selection,
  TextSelection,
  type EditorState,
  type Transaction,
} from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import { useState, useSyncExternalStore } from "react";

import { MARKDOWN_SOURCE_MARK } from "~/composer-rich-text";

export type ComposerImePhase =
  | { readonly kind: "idle" }
  | {
      readonly kind: "native";
      readonly from: number;
      readonly to: number;
      readonly inCodeBlock: boolean;
      readonly marks: readonly Mark[];
    }
  | {
      readonly kind: "managed-multiline";
      readonly from: number;
      readonly to: number;
      readonly compositionId: number;
      readonly inCodeBlock: boolean;
      readonly marks: readonly Mark[];
      readonly lastData: string;
    };

export interface ComposerImePluginState {
  readonly phase: ComposerImePhase;
}

const IME_PLUGIN_KEY = new PluginKey<ComposerImePluginState>("composerImeComposition");
const IME_META_KEY = "composerImePhaseTransition";

interface ImeRuntime {
  pendingMultilineData: string | null;
  suppressDomChanges: boolean;
  reconcileScheduled: boolean;
  synthesizingEnd: boolean;
  nextCompositionId: number;
  channel: MessageChannel;
  idleListeners: Set<() => void>;
  idleTickListeners: Set<() => void>;
  idleEpoch: number;
  deferredSync: boolean;
  appliedAttrs: Record<string, string> | null;
  pendingAttrs: Record<string, string> | null;
}

const runtimes = new WeakMap<EditorView, ImeRuntime>();
const subscribeNoop = () => () => {};
const getZeroSnapshot = () => 0;

function getRuntime(view: EditorView): ImeRuntime {
  let rt = runtimes.get(view);
  if (!rt) {
    const channel = new MessageChannel();
    rt = {
      pendingMultilineData: null,
      suppressDomChanges: false,
      reconcileScheduled: false,
      synthesizingEnd: false,
      nextCompositionId: 100_000,
      channel,
      idleListeners: new Set(),
      idleTickListeners: new Set(),
      idleEpoch: 0,
      deferredSync: false,
      appliedAttrs: null,
      pendingAttrs: null,
    };
    channel.port1.onmessage = () => flushPendingMultiline(view);
    runtimes.set(view, rt);
  }
  return rt;
}

function scheduleMultilineReconcile(view: EditorView, data: string): void {
  const rt = getRuntime(view);
  rt.pendingMultilineData = data;
  rt.suppressDomChanges = true;
  // Clear ProseMirror's native composing state immediately so a DOMObserver flush
  // during multiline SetComposition cannot invoke protectLocalComposition on a
  // split CustomNodeViewDesc (such as ComposerCodeBlockNodeView).
  clearProseMirrorComposing(view);
  if (!rt.reconcileScheduled) {
    rt.reconcileScheduled = true;
    rt.channel.port2.postMessage(null);
  }
}

export function getComposerImePhase(state: EditorState): ComposerImePhase {
  return IME_PLUGIN_KEY.getState(state)?.phase ?? { kind: "idle" };
}

export function isComposerImeComposing(view: EditorView): boolean {
  const phase = getComposerImePhase(view.state);
  const rt = getRuntime(view);
  return view.composing || phase.kind !== "idle" || rt.pendingMultilineData !== null;
}

export function onComposerImeIdle(view: EditorView, listener: () => void): () => void {
  const rt = getRuntime(view);
  rt.idleListeners.add(listener);
  return () => {
    rt.idleListeners.delete(listener);
  };
}

function isComposerImeSyncBlocked(view: EditorView, _idleTick: number): boolean {
  return isComposerImeComposing(view);
}

function markComposerImeDeferredSync(view: EditorView): void {
  getRuntime(view).deferredSync = true;
}

export function shouldDeferComposerImeControlledSync(
  view: EditorView,
  idleTick: number,
  options: { readonly draftChanged: boolean; readonly needsSync: boolean },
): boolean {
  if (!options.draftChanged && isComposerImeSyncBlocked(view, idleTick)) {
    if (options.needsSync) {
      markComposerImeDeferredSync(view);
    }
    return true;
  }
  if (options.draftChanged && isComposerImeComposing(view)) {
    finalizeComposerImeComposition(view);
  }
  return false;
}

export function shouldDeferComposerImeSync(view: EditorView, idleTick: number): boolean {
  if (isComposerImeSyncBlocked(view, idleTick)) {
    markComposerImeDeferredSync(view);
    return true;
  }
  return false;
}

export function createComposerImeDeferredDispatch(
  view: EditorView,
  run: () => void,
): { readonly dispatch: () => void; readonly dispose: () => void } {
  let pending = false;
  const dispatch = () => {
    if (isComposerImeComposing(view)) {
      pending = true;
      return;
    }
    pending = false;
    run();
  };
  const unsubscribe = onComposerImeIdle(view, () => {
    if (pending) dispatch();
  });
  return {
    dispatch,
    dispose: () => {
      pending = false;
      unsubscribe();
    },
  };
}

function subscribeIdleTick(view: EditorView, listener: () => void): () => void {
  const rt = getRuntime(view);
  rt.idleTickListeners.add(listener);
  return () => {
    rt.idleTickListeners.delete(listener);
  };
}

export function useComposerImeIdleTick(editor: Editor | null): number {
  const view = editor && !editor.isDestroyed ? editor.view : null;
  return useSyncExternalStore(
    (onStoreChange) => (view ? subscribeIdleTick(view, onStoreChange) : subscribeNoop()),
    () => (view ? getRuntime(view).idleEpoch : 0),
    getZeroSnapshot,
  );
}

export function useStableInitialValue<T>(factory: () => T): T {
  const [initial] = useState(factory);
  return initial;
}

function notifyIdle(view: EditorView): void {
  if (view.isDestroyed || isComposerImeComposing(view)) return;
  const rt = getRuntime(view);
  if (rt.pendingAttrs !== null) {
    syncComposerEditorAttributes(view, rt.pendingAttrs);
  }
  if (rt.deferredSync) {
    rt.deferredSync = false;
    rt.idleEpoch += 1;
    for (const listener of rt.idleTickListeners) {
      listener();
    }
  }
  for (const listener of rt.idleListeners) {
    listener();
  }
}

// Wait two microtasks after compositionend so prosemirror-view's own
// Promise.resolve().then(() => domObserver.flush()) commits before deferred syncs run.
function scheduleNotifyIdle(view: EditorView): void {
  queueMicrotask(() => {
    queueMicrotask(() => notifyIdle(view));
  });
}

function clearProseMirrorComposing(view: EditorView): void {
  if (view.isDestroyed || !view.composing) return;
  const rt = getRuntime(view);
  rt.synthesizingEnd = true;
  view.dom.dispatchEvent(new CompositionEvent("compositionend", { data: "" }));
  rt.synthesizingEnd = false;
}

export function buildMultilineReplacementTransaction(
  state: EditorState,
  from: number,
  to: number,
  text: string,
  inCodeBlock: boolean,
  marks: readonly Mark[],
  compositionId: number,
  nextPhase: ComposerImePhase,
): Transaction {
  const clampedFrom = Math.max(0, Math.min(from, state.doc.content.size));
  const clampedTo = Math.max(clampedFrom, Math.min(to, state.doc.content.size));
  let tr = state.tr;

  if (text.length === 0) {
    tr = tr.delete(clampedFrom, clampedTo);
  } else if (inCodeBlock) {
    // Code blocks forbid marks; inserting unmarked text keeps token offsets aligned.
    tr = tr.replaceWith(clampedFrom, clampedTo, state.schema.text(text));
  } else {
    const lines = text.split(/\r?\n/);
    const effectiveMarks =
      lines.length > 1 ? marks.filter((mark) => mark.type.name !== MARKDOWN_SOURCE_MARK) : marks;
    const paragraphType = state.schema.nodes.paragraph!;
    const nodes: ProseMirrorNode[] = lines.map((line) =>
      paragraphType.create(
        null,
        line.length > 0 ? state.schema.text(line, effectiveMarks) : undefined,
      ),
    );
    const slice = new Slice(Fragment.from(nodes), 1, 1);
    tr = tr.replace(clampedFrom, clampedTo, slice);
  }

  const nextFrom = tr.mapping.map(clampedFrom, -1);
  const nextTo = tr.mapping.map(clampedTo, 1);
  const resolvedPhase: ComposerImePhase =
    nextPhase.kind === "managed-multiline"
      ? { ...nextPhase, from: nextFrom, to: Math.max(nextFrom, nextTo) }
      : nextPhase;

  tr.setSelection(Selection.near(tr.doc.resolve(nextTo), -1));
  tr.setMeta("composition", compositionId);
  tr.setMeta(IME_META_KEY, resolvedPhase);
  return tr.scrollIntoView();
}

export function finalizeComposerImeComposition(view: EditorView): void {
  const rt = getRuntime(view);
  rt.pendingMultilineData = null;
  rt.suppressDomChanges = false;
  rt.reconcileScheduled = false;
  // Clear ProseMirror's native composing state before removing inline decorations
  // so CustomNodeViewDesc.protectLocalComposition never runs against a split NodeView DOM.
  clearProseMirrorComposing(view);
  const phase = getComposerImePhase(view.state);
  if (phase.kind !== "idle") {
    view.dispatch(
      view.state.tr
        .setMeta(IME_META_KEY, { kind: "idle" } satisfies ComposerImePhase)
        .setMeta("addToHistory", false),
    );
  }
  notifyIdle(view);
}

export function shouldIgnoreKeyDownDuringIme(view: EditorView, event: KeyboardEvent): boolean {
  const rt = getRuntime(view);
  if (rt.suppressDomChanges || rt.pendingMultilineData !== null) return true;
  if (event.key === "Enter" && (event.isComposing || event.keyCode === 229)) return true;
  // prosemirror-view readDOMChange synthesizes untrusted Enter/Backspace key events mid-composition.
  if (!event.isTrusted && isComposerImeComposing(view)) return true;
  return false;
}

export function shallowEqualEditorAttributes(
  a: Record<string, string>,
  b: Record<string, string>,
): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

export function syncComposerEditorAttributes(
  view: EditorView,
  nextAttrs: Record<string, string>,
): void {
  const rt = getRuntime(view);
  if (rt.appliedAttrs && shallowEqualEditorAttributes(rt.appliedAttrs, nextAttrs)) {
    rt.pendingAttrs = null;
    return;
  }
  if (isComposerImeComposing(view)) {
    rt.pendingAttrs = nextAttrs;
    return;
  }
  rt.appliedAttrs = nextAttrs;
  rt.pendingAttrs = null;
  const tiptapEditor = (view.dom as { editor?: Editor }).editor;
  if (tiptapEditor?.options.editorProps) {
    tiptapEditor.options.editorProps.attributes = nextAttrs;
  }
  view.setProps({ attributes: nextAttrs });
}

function resolveNativeCompositionCaretPos(
  view: EditorView,
  tr: Transaction,
  textNode: Text,
  offset: number,
): number | null {
  let blockEl: globalThis.Node | null = textNode.parentNode;
  while (blockEl && blockEl.parentNode !== view.dom) {
    blockEl = blockEl.parentNode;
  }
  if (!blockEl || blockEl.parentNode !== view.dom) return null;
  const blockIndex = Array.prototype.indexOf.call(view.dom.childNodes, blockEl);
  if (blockIndex < 0 || blockIndex >= tr.doc.childCount) return null;

  let blockPos = 0;
  for (let i = 0; i < blockIndex; i += 1) {
    blockPos += tr.doc.child(i).nodeSize;
  }
  const blockNode = tr.doc.child(blockIndex);
  if (blockNode.type.name !== "paragraph") return null;

  let pmOffset = 0;
  let found = false;
  const walk = (node: globalThis.Node) => {
    if (found) return;
    if (node === textNode) {
      pmOffset += Math.max(0, Math.min(offset, textNode.data.length));
      found = true;
      return;
    }
    if (node.nodeType === 3) {
      pmOffset += (node as Text).data.length;
      return;
    }
    if (node instanceof HTMLElement) {
      if (node.contentEditable === "false") {
        pmOffset += 1;
        return;
      }
      if (node.tagName === "BR") {
        if (!node.classList.contains("ProseMirror-trailingBreak")) {
          pmOffset += 1;
        }
        return;
      }
      for (const child of node.childNodes) {
        walk(child);
        if (found) return;
      }
    }
  };
  walk(blockEl);
  if (!found) return null;
  const targetPos = blockPos + 1 + pmOffset;
  if (targetPos < blockPos + 1 || targetPos > blockPos + 1 + blockNode.content.size) return null;
  return targetPos;
}

function flushPendingMultiline(view: EditorView): void {
  const rt = getRuntime(view);
  rt.reconcileScheduled = false;
  rt.suppressDomChanges = false;
  const text = rt.pendingMultilineData;
  if (text === null || view.isDestroyed) return;
  rt.pendingMultilineData = null;

  const phase = getComposerImePhase(view.state);
  let from: number;
  let to: number;
  let inCodeBlock: boolean;
  let marks: readonly Mark[];
  let compositionId: number;

  if (phase.kind === "managed-multiline") {
    from = phase.from;
    to = phase.to;
    inCodeBlock = phase.inCodeBlock;
    marks = phase.marks;
    compositionId = phase.compositionId;
  } else if (phase.kind === "native") {
    from = phase.from;
    to = phase.to;
    inCodeBlock = phase.inCodeBlock;
    marks = phase.marks;
    rt.nextCompositionId += 1;
    compositionId = rt.nextCompositionId;
  } else {
    const sel = view.state.selection;
    from = sel.from;
    to = sel.to;
    inCodeBlock = sel.$from.parent.type.spec.code === true;
    marks = sel.$from.marks();
    rt.nextCompositionId += 1;
    compositionId = rt.nextCompositionId;
  }

  // Clear ProseMirror's native composing flag before redrawing so protectLocalComposition
  // does not preserve Blink's split text nodes from multiline SetComposition.
  clearProseMirrorComposing(view);

  const tr = buildMultilineReplacementTransaction(
    view.state,
    from,
    to,
    text,
    inCodeBlock,
    marks,
    compositionId,
    {
      kind: "managed-multiline",
      from,
      to,
      compositionId,
      inCodeBlock,
      marks,
      lastData: text,
    },
  );
  view.dispatch(tr);
}

export const ComposerImeCompositionExtension = Extension.create({
  name: "composerImeComposition",

  dispatchTransaction({ transaction, next }) {
    const view = this.editor.view;
    const rt = getRuntime(view);

    // Drop Blink's intermediate multi-step DOMObserver transactions while a multiline
    // SetComposition is in flight; flushPendingMultiline applies one clean slice right after.
    if (
      rt.suppressDomChanges &&
      transaction.getMeta(IME_META_KEY) === undefined &&
      !isHistoryTransaction(transaction)
    ) {
      return;
    }

    // Preserve valid Chromium mid-composition caret offsets that prosemirror-view's mkTr
    // heuristic otherwise moves to the end of the composition diff.
    const phase = getComposerImePhase(view.state);
    if (
      phase.kind === "native" &&
      transaction.docChanged &&
      transaction.getMeta("composition") != null &&
      transaction.getMeta(IME_META_KEY) === undefined
    ) {
      const domSel = window.getSelection();
      if (
        domSel &&
        domSel.isCollapsed &&
        domSel.focusNode &&
        domSel.focusNode.nodeType === 3 &&
        view.dom.contains(domSel.focusNode)
      ) {
        const truePos = resolveNativeCompositionCaretPos(
          view,
          transaction,
          domSel.focusNode as Text,
          domSel.focusOffset,
        );
        if (
          truePos !== null &&
          transaction.selection.empty &&
          transaction.selection.head !== truePos
        ) {
          transaction.setSelection(TextSelection.create(transaction.doc, truePos));
        }
      }
    }

    next(transaction);
  },

  addProseMirrorPlugins() {
    return [
      new Plugin<ComposerImePluginState>({
        key: IME_PLUGIN_KEY,
        state: {
          init: () => ({ phase: { kind: "idle" } }),
          apply(tr, value) {
            const explicit = tr.getMeta(IME_META_KEY) as ComposerImePhase | undefined;
            if (explicit !== undefined) {
              return { phase: explicit };
            }
            if (!tr.docChanged || value.phase.kind === "idle") return value;
            const mappedFrom = tr.mapping.map(value.phase.from, -1);
            const mappedTo = tr.mapping.map(value.phase.to, 1);
            return {
              phase: {
                ...value.phase,
                from: mappedFrom,
                to: Math.max(mappedFrom, mappedTo),
              },
            };
          },
        },
        props: {
          decorations(state) {
            const phase = getComposerImePhase(state);
            if (phase.kind !== "managed-multiline" || phase.from >= phase.to) {
              return DecorationSet.empty;
            }
            return DecorationSet.create(state.doc, [
              Decoration.inline(phase.from, phase.to, {
                class: "composer-ime-composing",
                style: "text-decoration: underline; text-underline-offset: 2px;",
              }),
            ]);
          },
          handleDOMEvents: {
            compositionstart(view) {
              const phase = getComposerImePhase(view.state);
              if (phase.kind === "managed-multiline") {
                // Reuse the existing managed range when Blink opens a fresh composition
                // after our clean DOM redraw detached its prior composition range.
                return false;
              }
              const sel = view.state.selection;
              const inCodeBlock = sel.$from.parent.type.spec.code === true;
              const marks = sel.$from.marks();
              view.dispatch(
                view.state.tr
                  .setMeta(IME_META_KEY, {
                    kind: "native",
                    from: sel.from,
                    to: sel.to,
                    inCodeBlock,
                    marks,
                  } satisfies ComposerImePhase)
                  .setMeta("addToHistory", false),
              );
              return false;
            },
            compositionupdate(view, event) {
              const data = event.data ?? "";
              const phase = getComposerImePhase(view.state);
              if (!data.includes("\n") && phase.kind !== "managed-multiline") {
                return false;
              }
              scheduleMultilineReconcile(view, data);
              return false;
            },
            beforeinput(view, event) {
              const rt = getRuntime(view);
              const phase = getComposerImePhase(view.state);
              if (event.inputType === "insertCompositionText" && typeof event.data === "string") {
                if (event.data.includes("\n") || phase.kind === "managed-multiline") {
                  scheduleMultilineReconcile(view, event.data);
                }
                return false;
              }
              if (
                event.inputType === "insertText" &&
                !event.isComposing &&
                (phase.kind === "managed-multiline" ||
                  (phase.kind === "native" && rt.pendingMultilineData !== null))
              ) {
                const finalText = event.data ?? "";
                event.preventDefault();
                rt.pendingMultilineData = null;
                rt.suppressDomChanges = false;
                rt.reconcileScheduled = false;
                const compositionId =
                  phase.kind === "managed-multiline"
                    ? phase.compositionId
                    : (rt.nextCompositionId += 1);
                clearProseMirrorComposing(view);
                const tr = buildMultilineReplacementTransaction(
                  view.state,
                  phase.from,
                  phase.to,
                  finalText,
                  phase.inCodeBlock,
                  phase.marks,
                  compositionId,
                  { kind: "idle" },
                );
                view.dispatch(tr);
                notifyIdle(view);
                return true;
              }
              return false;
            },
            compositionend(view, event) {
              const rt = getRuntime(view);
              if (rt.synthesizingEnd) return false;
              const phase = getComposerImePhase(view.state);
              if (
                phase.kind === "managed-multiline" ||
                (phase.kind === "native" && rt.pendingMultilineData !== null)
              ) {
                const fallbackData =
                  phase.kind === "managed-multiline"
                    ? phase.lastData
                    : (rt.pendingMultilineData ?? "");
                rt.pendingMultilineData = null;
                rt.suppressDomChanges = false;
                rt.reconcileScheduled = false;
                const compositionId =
                  phase.kind === "managed-multiline"
                    ? phase.compositionId
                    : (rt.nextCompositionId += 1);
                const finalText = event.data ?? fallbackData;
                clearProseMirrorComposing(view);
                const tr = buildMultilineReplacementTransaction(
                  view.state,
                  phase.from,
                  phase.to,
                  finalText,
                  phase.inCodeBlock,
                  phase.marks,
                  compositionId,
                  { kind: "idle" },
                );
                view.dispatch(tr);
                scheduleNotifyIdle(view);
                return false;
              }
              if (phase.kind === "native") {
                view.dispatch(
                  view.state.tr
                    .setMeta(IME_META_KEY, { kind: "idle" } satisfies ComposerImePhase)
                    .setMeta("addToHistory", false),
                );
                scheduleNotifyIdle(view);
              }
              return false;
            },
            keydown(view, event) {
              const phase = getComposerImePhase(view.state);
              if (
                phase.kind === "managed-multiline" &&
                !event.isComposing &&
                event.keyCode !== 229
              ) {
                finalizeComposerImeComposition(view);
              }
              return false;
            },
            mousedown(view) {
              if (getComposerImePhase(view.state).kind === "managed-multiline") {
                finalizeComposerImeComposition(view);
              }
              return false;
            },
            pointerdown(view) {
              if (getComposerImePhase(view.state).kind === "managed-multiline") {
                finalizeComposerImeComposition(view);
              }
              return false;
            },
            blur(view) {
              if (getComposerImePhase(view.state).kind === "managed-multiline") {
                finalizeComposerImeComposition(view);
              }
              return false;
            },
            paste(view) {
              if (getComposerImePhase(view.state).kind === "managed-multiline") {
                finalizeComposerImeComposition(view);
              }
              return false;
            },
            drop(view) {
              if (getComposerImePhase(view.state).kind === "managed-multiline") {
                finalizeComposerImeComposition(view);
              }
              return false;
            },
          },
        },
        view(view) {
          const rt = getRuntime(view);
          return {
            destroy() {
              rt.pendingMultilineData = null;
              rt.suppressDomChanges = false;
              rt.reconcileScheduled = false;
              rt.deferredSync = false;
              rt.pendingAttrs = null;
              rt.idleListeners.clear();
              rt.idleTickListeners.clear();
              rt.channel.port1.onmessage = null;
              rt.channel.port1.close();
              rt.channel.port2.close();
            },
          };
        },
      }),
    ];
  },
});
