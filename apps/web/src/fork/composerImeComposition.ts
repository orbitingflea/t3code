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
import type { UseEditorOptions } from "@tiptap/react";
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
  pendingManagedStart: boolean;
  synthesizingEnd: boolean;
  nextCompositionId: number;
  channel: MessageChannel | null;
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
    rt = {
      pendingMultilineData: null,
      suppressDomChanges: false,
      reconcileScheduled: false,
      pendingManagedStart: false,
      synthesizingEnd: false,
      nextCompositionId: 100_000,
      channel: null,
      idleListeners: new Set(),
      idleTickListeners: new Set(),
      idleEpoch: 0,
      deferredSync: false,
      appliedAttrs: null,
      pendingAttrs: null,
    };
    runtimes.set(view, rt);
  }
  return rt;
}

function scheduleMultilineReconcile(view: EditorView, data: string): void {
  const rt = getRuntime(view);
  const phase = getComposerImePhase(view.state);
  if (phase.kind === "native" && !view.composing && rt.pendingMultilineData === null) {
    view.dispatch(
      view.state.tr
        .setMeta(IME_META_KEY, { kind: "idle" } satisfies ComposerImePhase)
        .setMeta("addToHistory", false),
    );
  }
  rt.pendingManagedStart = false;
  rt.pendingMultilineData = data;
  rt.suppressDomChanges = true;
  // Clear ProseMirror's native composing state immediately so a DOMObserver flush
  // during multiline SetComposition cannot invoke protectLocalComposition on a
  // split CustomNodeViewDesc (such as ComposerCodeBlockNodeView).
  clearProseMirrorComposing(view);
  if (!rt.reconcileScheduled) {
    rt.reconcileScheduled = true;
    if (!rt.channel) {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => flushPendingMultiline(view);
      rt.channel = channel;
    }
    rt.channel.port2.postMessage(null);
  }
}

export function getComposerImePhase(state: EditorState): ComposerImePhase {
  return IME_PLUGIN_KEY.getState(state)?.phase ?? { kind: "idle" };
}

export function isComposerImeComposing(view: EditorView): boolean {
  const phase = getComposerImePhase(view.state);
  const rt = getRuntime(view);
  return view.composing || phase.kind === "managed-multiline" || rt.pendingMultilineData !== null;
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
  options: { readonly valueChanged: boolean },
): boolean {
  if (!options.valueChanged && isComposerImeSyncBlocked(view, idleTick)) {
    markComposerImeDeferredSync(view);
    return true;
  }
  if (options.valueChanged && isComposerImeComposing(view)) {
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
  const view = editor?.isInitialized && !editor.isDestroyed ? editor.view : null;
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

export function useStableComposerEditorOptions(options: UseEditorOptions): UseEditorOptions {
  const [initial] = useState(() => ({
    content: options.content,
    editable: options.editable,
    editorProps: options.editorProps,
  }));
  return {
    ...options,
    ...(initial.content !== undefined ? { content: initial.content } : {}),
    ...(initial.editable !== undefined ? { editable: initial.editable } : {}),
    ...(initial.editorProps !== undefined ? { editorProps: initial.editorProps } : {}),
  };
}

function notifyIdle(view: EditorView): void {
  if (view.isDestroyed || isComposerImeComposing(view)) return;
  const phase = getComposerImePhase(view.state);
  if (phase.kind === "native") {
    const storedMarks = view.state.storedMarks;
    const tr = view.state.tr
      .setMeta(IME_META_KEY, { kind: "idle" } satisfies ComposerImePhase)
      .setMeta("addToHistory", false);
    if (storedMarks) {
      tr.setStoredMarks(storedMarks);
    }
    view.dispatch(tr);
  }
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
  if (view.editable === false) {
    // prosemirror-view skips editHandlers.compositionend when !view.editable,
    // but updateStateInner always clears composition when state.storedMarks is non-null.
    const previousStoredMarks = view.state.storedMarks;
    view.dispatch(
      view.state.tr.setStoredMarks(previousStoredMarks ?? []).setMeta("addToHistory", false),
    );
    if (previousStoredMarks === null && !view.isDestroyed) {
      view.dispatch(view.state.tr.setStoredMarks(null).setMeta("addToHistory", false));
    }
    return;
  }
  const rt = getRuntime(view);
  rt.synthesizingEnd = true;
  view.dom.dispatchEvent(new CompositionEvent("compositionend", { data: "" }));
  rt.synthesizingEnd = false;
}

function normalizeCompositionContent(text: string): string {
  return text.replace(/[\s\p{P}\p{S}]+/gu, "").toLowerCase();
}

function longestCommonSubsequenceLength(a: string, b: string): number {
  const aChars = Array.from(a);
  const bChars = Array.from(b);
  let start = 0;
  const minLen = Math.min(aChars.length, bChars.length);
  while (start < minLen && aChars[start] === bChars[start]) start += 1;

  let aEnd = aChars.length;
  let bEnd = bChars.length;
  while (aEnd > start && bEnd > start && aChars[aEnd - 1] === bChars[bEnd - 1]) {
    aEnd -= 1;
    bEnd -= 1;
  }

  const fixed = start + (aChars.length - aEnd);
  const aMid = aChars.slice(start, aEnd);
  const bMid = bChars.slice(start, bEnd);
  if (aMid.length === 0 || bMid.length === 0) return fixed;

  const short = aMid.length <= bMid.length ? aMid : bMid;
  const long = aMid.length <= bMid.length ? bMid : aMid;
  const maxShort = Math.min(short.length, 256);
  const maxLong = Math.min(long.length, 256);

  const prevRow = new Uint16Array(maxShort + 1);
  const currRow = new Uint16Array(maxShort + 1);
  for (let i = 1; i <= maxLong; i += 1) {
    const ch = long[i - 1]!;
    for (let j = 1; j <= maxShort; j += 1) {
      if (ch === short[j - 1]) {
        currRow[j] = prevRow[j - 1]! + 1;
      } else {
        const up = prevRow[j]!;
        const left = currRow[j - 1]!;
        currRow[j] = up >= left ? up : left;
      }
    }
    prevRow.set(currRow);
  }
  return fixed + prevRow[maxShort]!;
}

function isLikelyMultilineCollapse(previous: string, next: string): boolean {
  const prevNorm = normalizeCompositionContent(previous);
  const nextNorm = normalizeCompositionContent(next);
  if (prevNorm.length === 0) {
    const prevFlat = previous.replace(/\s+/g, "");
    const nextFlat = next.replace(/\s+/g, "");
    return prevFlat.length > 0 && prevFlat === nextFlat;
  }
  if (nextNorm.length === 0) return false;
  if (prevNorm === nextNorm) return true;
  const prevCount = Array.from(prevNorm).length;
  const nextCount = Array.from(nextNorm).length;
  if (nextCount * 5 < prevCount * 3 || prevCount * 2 < nextCount) {
    return false;
  }
  const lcs = longestCommonSubsequenceLength(prevNorm, nextNorm);
  return lcs * 5 >= prevCount * 3 && lcs * 2 >= nextCount;
}

function shouldContinueManagedMultiline(lastData: string, nextData: string): boolean {
  return nextData.includes("\n") || isLikelyMultilineCollapse(lastData, nextData);
}

function isLikelyMultilineCommit(lastData: string, nextText: string): boolean {
  if (nextText.length === 0 || nextText.includes("\n") || !lastData.includes("\n")) {
    return true;
  }
  return isLikelyMultilineCollapse(lastData, nextText);
}

function transitionManagedToNative(view: EditorView): void {
  const rt = getRuntime(view);
  rt.pendingManagedStart = false;
  rt.pendingMultilineData = null;
  rt.suppressDomChanges = false;
  rt.reconcileScheduled = false;
  clearProseMirrorComposing(view);
  const sel = view.state.selection;
  view.dispatch(
    view.state.tr
      .setMeta(IME_META_KEY, {
        kind: "native",
        from: sel.from,
        to: sel.to,
        inCodeBlock: sel.$from.parent.type.spec.code === true,
        marks: sel.$from.marks(),
      } satisfies ComposerImePhase)
      .setMeta("addToHistory", false),
  );
}

function handleCompositionInterrupt(view: EditorView): boolean {
  if (getComposerImePhase(view.state).kind === "managed-multiline") {
    finalizeComposerImeComposition(view);
  } else if (isComposerImeComposing(view)) {
    scheduleNotifyIdle(view);
  }
  return false;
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
    const $from = state.doc.resolve(clampedFrom);
    const $to = state.doc.resolve(clampedTo);
    const hardBreakType = state.schema.nodes.hardBreak;
    const inListItem =
      $from.depth > 1 &&
      $from.sameParent($to) &&
      ($from.node(-1).type.name === "listItem" || $from.node(-1).type.name === "taskItem");
    if (inListItem && lines.length > 1 && hardBreakType) {
      const inlineNodes: ProseMirrorNode[] = [];
      for (let i = 0; i < lines.length; i += 1) {
        if (i > 0) inlineNodes.push(hardBreakType.create());
        const line = lines[i]!;
        if (line.length > 0) inlineNodes.push(state.schema.text(line, effectiveMarks));
      }
      tr = tr.replaceWith(clampedFrom, clampedTo, inlineNodes);
    } else {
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
  rt.pendingManagedStart = false;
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

    const phase = getComposerImePhase(view.state);

    // Drop empty deferred-normalization flushes (e.g. listNormalizationPlugin after
    // synthetic compositionend) while managed multiline frames are still active.
    if (
      (phase.kind === "managed-multiline" || rt.pendingMultilineData !== null) &&
      !transaction.docChanged &&
      !transaction.selectionSet &&
      !transaction.storedMarksSet &&
      transaction.getMeta(IME_META_KEY) === undefined &&
      transaction.getMeta("composition") === undefined
    ) {
      return;
    }

    // Preserve valid Chromium mid-composition caret offsets that prosemirror-view's mkTr
    // heuristic otherwise moves to the end of the composition diff.
    if (
      phase.kind === "native" &&
      view.composing &&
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
          const storedMarks = transaction.storedMarks;
          transaction.setSelection(TextSelection.create(transaction.doc, truePos));
          if (storedMarks) {
            transaction.setStoredMarks(storedMarks);
          }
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
            compositionstart(view, event) {
              const rt = getRuntime(view);
              const phase = getComposerImePhase(view.state);
              if (phase.kind === "managed-multiline") {
                // Defer deciding whether this fresh Blink composition continues the managed
                // multiline utterance or starts a new single-line utterance until data arrives.
                rt.pendingManagedStart = true;
                return false;
              }
              rt.pendingManagedStart = false;
              const sel = view.state.selection;
              let from = sel.from;
              if (sel.empty && event.data && event.data.length > 0) {
                const textBefore = sel.$from.parent.textBetween(
                  Math.max(0, sel.$from.parentOffset - event.data.length),
                  sel.$from.parentOffset,
                  undefined,
                  "\uFFFC",
                );
                if (textBefore === event.data) {
                  from = sel.from - event.data.length;
                }
              }
              const inCodeBlock = sel.$from.parent.type.spec.code === true;
              const marks = sel.$from.marks();
              view.dispatch(
                view.state.tr
                  .setMeta(IME_META_KEY, {
                    kind: "native",
                    from,
                    to: sel.to,
                    inCodeBlock,
                    marks,
                  } satisfies ComposerImePhase)
                  .setMeta("addToHistory", false),
              );
              return false;
            },
            compositionupdate(view, event) {
              const rt = getRuntime(view);
              const data = event.data ?? "";
              const phase = getComposerImePhase(view.state);
              if (phase.kind === "managed-multiline" && rt.pendingManagedStart) {
                rt.pendingManagedStart = false;
                if (!shouldContinueManagedMultiline(phase.lastData, data)) {
                  transitionManagedToNative(view);
                  return false;
                }
              }
              if (!data.includes("\n") && phase.kind !== "managed-multiline") {
                return false;
              }
              scheduleMultilineReconcile(view, data);
              return true;
            },
            beforeinput(view, event) {
              const rt = getRuntime(view);
              const phase = getComposerImePhase(view.state);
              if (event.inputType === "insertCompositionText" && typeof event.data === "string") {
                if (phase.kind === "managed-multiline" && rt.pendingManagedStart) {
                  rt.pendingManagedStart = false;
                  if (!shouldContinueManagedMultiline(phase.lastData, event.data)) {
                    transitionManagedToNative(view);
                    return false;
                  }
                }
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
                if (
                  phase.kind === "managed-multiline" &&
                  rt.pendingMultilineData === null &&
                  !isLikelyMultilineCommit(phase.lastData, finalText)
                ) {
                  finalizeComposerImeComposition(view);
                  return false;
                }
                event.preventDefault();
                rt.pendingMultilineData = null;
                rt.suppressDomChanges = false;
                rt.reconcileScheduled = false;
                rt.pendingManagedStart = false;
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
              if (
                phase.kind === "managed-multiline" &&
                !event.isComposing &&
                rt.pendingMultilineData === null
              ) {
                finalizeComposerImeComposition(view);
              }
              return false;
            },
            compositionend(view, event) {
              const rt = getRuntime(view);
              if (rt.synthesizingEnd) return false;
              rt.pendingManagedStart = false;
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
              if (view.editable === false && view.composing) {
                clearProseMirrorComposing(view);
              }
              if (phase.kind === "native") {
                view.dispatch(
                  view.state.tr
                    .setMeta(IME_META_KEY, { kind: "idle" } satisfies ComposerImePhase)
                    .setMeta("addToHistory", false),
                );
              }
              scheduleNotifyIdle(view);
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
            touchstart: handleCompositionInterrupt,
            mousedown: handleCompositionInterrupt,
            pointerdown: handleCompositionInterrupt,
            contextmenu: handleCompositionInterrupt,
            blur: handleCompositionInterrupt,
            paste: handleCompositionInterrupt,
            drop: handleCompositionInterrupt,
          },
        },
        view(view) {
          let wasComposing = isComposerImeComposing(view);
          return {
            update(currentView) {
              const nowComposing = isComposerImeComposing(currentView);
              if (wasComposing && !nowComposing) {
                scheduleNotifyIdle(currentView);
              }
              wasComposing = nowComposing;
            },
            destroy() {
              const rt = runtimes.get(view);
              if (!rt) return;
              rt.pendingMultilineData = null;
              rt.suppressDomChanges = false;
              rt.reconcileScheduled = false;
              rt.pendingManagedStart = false;
              if (rt.channel) {
                rt.channel.port1.onmessage = null;
                rt.channel.port1.close();
                rt.channel.port2.close();
                rt.channel = null;
              }
            },
          };
        },
      }),
    ];
  },
});
