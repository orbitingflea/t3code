import { Schema } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { describe, expect, it, vi } from "vite-plus/test";

import { MARKDOWN_SOURCE_MARK } from "@t3tools/client-runtime/composer-editor/rich-text";
import {
  buildMultilineReplacementTransaction,
  ComposerImeCompositionExtension,
  finalizeComposerImeComposition,
  getComposerImePhase,
  isComposerImeComposing,
  onComposerImeIdle,
  shallowEqualEditorAttributes,
  shouldIgnoreKeyDownDuringIme,
  syncComposerEditorAttributes,
} from "./composerImeComposition";

const testSchema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "inline*" },
    codeBlock: { group: "block", content: "text*", marks: "", code: true },
    bulletList: { group: "block", content: "listItem+" },
    listItem: { content: "paragraph bulletList*" },
    text: { group: "inline" },
  },
  marks: {
    bold: {},
    [MARKDOWN_SOURCE_MARK]: {},
  },
});

function createImePlugin() {
  const addPlugins = ComposerImeCompositionExtension.config.addProseMirrorPlugins;
  if (!addPlugins) throw new Error("Missing addProseMirrorPlugins");
  const plugins = addPlugins.call({} as never);
  return plugins[0]!;
}

function createState(doc = testSchema.node("doc", null, [testSchema.node("paragraph")])) {
  return EditorState.create({
    schema: testSchema,
    doc,
    plugins: [createImePlugin()],
  });
}

function serializeParagraphs(state: EditorState): string {
  const lines: string[] = [];
  state.doc.forEach((node) => {
    lines.push(node.textContent);
  });
  return lines.join("\n");
}

function createMockView(initialState: EditorState, composing = false) {
  let state = initialState;
  const setProps = vi.fn();
  const dispatchEvent = vi.fn();
  const view = {
    get state() {
      return state;
    },
    composing,
    isDestroyed: false,
    dom: { dispatchEvent },
    setProps,
    dispatch(tr: EditorState["tr"]) {
      state = state.apply(tr);
    },
  } as unknown as EditorView & { composing: boolean };
  return { view, setProps, dispatchEvent };
}

describe("composerImeComposition", () => {
  it("starts in the idle phase", () => {
    const state = createState();
    expect(getComposerImePhase(state)).toEqual({ kind: "idle" });
  });

  it("replaces streaming multiline frames with trailing newlines and collapses back cleanly", () => {
    let state = createState();
    const nextPhase = (text: string) =>
      ({
        kind: "managed-multiline",
        from: 1,
        to: 1,
        compositionId: 42,
        inCodeBlock: false,
        marks: [],
        lastData: text,
      }) as const;

    // Frame 1: trailing newline
    let tr = buildMultilineReplacementTransaction(
      state,
      1,
      1,
      "第一句\n",
      false,
      [],
      42,
      nextPhase("第一句\n"),
    );
    state = state.apply(tr);
    expect(serializeParagraphs(state)).toBe("第一句\n");
    expect(tr.getMeta("composition")).toBe(42);
    let phase = getComposerImePhase(state);
    expect(phase.kind).toBe("managed-multiline");
    if (phase.kind !== "managed-multiline") throw new Error("Expected managed-multiline");

    // Frame 2: second line with trailing newline
    tr = buildMultilineReplacementTransaction(
      state,
      phase.from,
      phase.to,
      "第一句\n第二句\n",
      false,
      [],
      42,
      nextPhase("第一句\n第二句\n"),
    );
    state = state.apply(tr);
    expect(serializeParagraphs(state)).toBe("第一句\n第二句\n");
    phase = getComposerImePhase(state);
    if (phase.kind !== "managed-multiline") throw new Error("Expected managed-multiline");

    // Frame 3: collapse back to a single line
    tr = buildMultilineReplacementTransaction(
      state,
      phase.from,
      phase.to,
      "合并成一句",
      false,
      [],
      42,
      nextPhase("合并成一句"),
    );
    state = state.apply(tr);
    expect(serializeParagraphs(state)).toBe("合并成一句");
    expect(state.doc.childCount).toBe(1);
    phase = getComposerImePhase(state);
    if (phase.kind !== "managed-multiline") throw new Error("Expected managed-multiline");

    // Commit to idle
    tr = buildMultilineReplacementTransaction(
      state,
      phase.from,
      phase.to,
      "合并成一句。",
      false,
      [],
      42,
      {
        kind: "idle",
      },
    );
    state = state.apply(tr);
    expect(serializeParagraphs(state)).toBe("合并成一句。");
    expect(getComposerImePhase(state)).toEqual({ kind: "idle" });
  });

  it("handles mid-paragraph insertion, re-replacement, and empty deletion", () => {
    let state = createState(
      testSchema.node("doc", null, [
        testSchema.node("paragraph", null, [testSchema.text("前面后面")]),
      ]),
    );

    let tr = buildMultilineReplacementTransaction(state, 3, 3, "第一行\n第二行", false, [], 7, {
      kind: "managed-multiline",
      from: 3,
      to: 3,
      compositionId: 7,
      inCodeBlock: false,
      marks: [],
      lastData: "第一行\n第二行",
    });
    state = state.apply(tr);
    expect(serializeParagraphs(state)).toBe("前面第一行\n第二行后面");
    let phase = getComposerImePhase(state);
    if (phase.kind !== "managed-multiline") throw new Error("Expected managed-multiline");

    tr = buildMultilineReplacementTransaction(state, phase.from, phase.to, "", false, [], 7, {
      kind: "idle",
    });
    state = state.apply(tr);
    expect(serializeParagraphs(state)).toBe("前面后面");
    expect(getComposerImePhase(state)).toEqual({ kind: "idle" });
  });

  it("inserts unmarked text inside code blocks", () => {
    const doc = testSchema.node("doc", null, [
      testSchema.node("codeBlock", null, [testSchema.text("const x = 1;")]),
    ]);
    let state = createState(doc);
    const boldMark = testSchema.marks.bold!.create();

    const tr = buildMultilineReplacementTransaction(
      state,
      13,
      13,
      "\nconst y = 2;",
      true,
      [boldMark],
      9,
      { kind: "idle" },
    );
    state = state.apply(tr);
    expect(state.doc.childCount).toBe(1);
    expect(state.doc.child(0).type.name).toBe("codeBlock");
    expect(state.doc.child(0).textContent).toBe("const x = 1;\nconst y = 2;");
  });

  it("strips markdownSource mark across multiline paragraph splits while keeping other marks", () => {
    const state = createState();
    const boldMark = testSchema.marks.bold!.create();
    const sourceMark = testSchema.marks[MARKDOWN_SOURCE_MARK]!.create();

    const multilineState = state.apply(
      buildMultilineReplacementTransaction(
        state,
        1,
        1,
        "line1\nline2",
        false,
        [boldMark, sourceMark],
        11,
        { kind: "idle" },
      ),
    );
    const line1Marks = multilineState.doc.child(0).firstChild?.marks.map((m) => m.type.name) ?? [];
    const line2Marks = multilineState.doc.child(1).firstChild?.marks.map((m) => m.type.name) ?? [];
    expect(line1Marks).toEqual(["bold"]);
    expect(line2Marks).toEqual(["bold"]);

    const singleLineState = state.apply(
      buildMultilineReplacementTransaction(
        state,
        1,
        1,
        "plain",
        false,
        [boldMark, sourceMark],
        12,
        { kind: "idle" },
      ),
    );
    const singleMarks =
      singleLineState.doc.child(0).firstChild?.marks.map((m) => m.type.name) ?? [];
    expect(singleMarks).toEqual(["bold", MARKDOWN_SOURCE_MARK]);
  });

  it("maps managed range cleanly across schema-fitted list items and preceding edits", () => {
    const listDoc = testSchema.node("doc", null, [
      testSchema.node("bulletList", null, [
        testSchema.node("listItem", null, [
          testSchema.node("paragraph", null, [testSchema.text("item")]),
        ]),
      ]),
    ]);
    let state = createState(listDoc);
    const endOfItem = 7;

    state = state.apply(
      buildMultilineReplacementTransaction(state, endOfItem, endOfItem, "a\nb", false, [], 15, {
        kind: "managed-multiline",
        from: endOfItem,
        to: endOfItem,
        compositionId: 15,
        inCodeBlock: false,
        marks: [],
        lastData: "a\nb",
      }),
    );
    let phase = getComposerImePhase(state);
    expect(phase.kind).toBe("managed-multiline");
    if (phase.kind !== "managed-multiline") throw new Error("Expected managed-multiline");
    expect(phase.from).toBeLessThan(phase.to);

    // Insert 2 characters before the managed range and verify range shifts by +2.
    const prevFrom = phase.from;
    const prevTo = phase.to;
    state = state.apply(state.tr.insertText("XX", 3));
    phase = getComposerImePhase(state);
    if (phase.kind !== "managed-multiline") throw new Error("Expected managed-multiline");
    expect(phase.from).toBe(prevFrom + 2);
    expect(phase.to).toBe(prevTo + 2);
  });

  it("checks attribute shallow equality and defers setProps while composing", () => {
    expect(shallowEqualEditorAttributes({ a: "1", b: "2" }, { b: "2", a: "1" })).toBe(true);
    expect(shallowEqualEditorAttributes({ a: "1" }, { a: "2" })).toBe(false);
    expect(shallowEqualEditorAttributes({ a: "1" }, { a: "1", b: "2" })).toBe(false);

    const { view, setProps } = createMockView(createState(), false);
    const idleSpy = vi.fn();
    const unsub = onComposerImeIdle(view, idleSpy);

    syncComposerEditorAttributes(view, { role: "textbox", "aria-placeholder": "Ask" });
    expect(setProps).toHaveBeenCalledTimes(1);

    // Identical attributes do not trigger another setProps call.
    syncComposerEditorAttributes(view, { "aria-placeholder": "Ask", role: "textbox" });
    expect(setProps).toHaveBeenCalledTimes(1);

    // Changed attributes while composing are deferred until idle.
    view.composing = true;
    expect(isComposerImeComposing(view)).toBe(true);
    syncComposerEditorAttributes(view, { role: "textbox", "aria-placeholder": "" });
    expect(setProps).toHaveBeenCalledTimes(1);

    // Finalizing clears composing, flushes deferred attributes, and notifies idle listeners.
    view.composing = false;
    finalizeComposerImeComposition(view);
    expect(setProps).toHaveBeenCalledTimes(2);
    expect(setProps).toHaveBeenLastCalledWith({
      attributes: { role: "textbox", "aria-placeholder": "" },
    });
    expect(idleSpy).toHaveBeenCalledTimes(1);
    unsub();
  });

  it("guards keydown events during IME composition", () => {
    const { view } = createMockView(createState(), false);
    expect(
      shouldIgnoreKeyDownDuringIme(view, {
        key: "Enter",
        isComposing: true,
        keyCode: 229,
        isTrusted: true,
      } as KeyboardEvent),
    ).toBe(true);
    expect(
      shouldIgnoreKeyDownDuringIme(view, {
        key: "Enter",
        isComposing: false,
        keyCode: 13,
        isTrusted: false,
      } as KeyboardEvent),
    ).toBe(false);

    // Plain single-line native composition does not swallow synthetic readDOMChange Enter/Backspace.
    view.composing = true;
    expect(
      shouldIgnoreKeyDownDuringIme(view, {
        key: "Enter",
        isComposing: false,
        keyCode: 13,
        isTrusted: false,
      } as KeyboardEvent),
    ).toBe(false);
    expect(
      shouldIgnoreKeyDownDuringIme(view, {
        key: "Backspace",
        isComposing: false,
        keyCode: 8,
        isTrusted: false,
      } as KeyboardEvent),
    ).toBe(false);
    expect(
      shouldIgnoreKeyDownDuringIme(view, {
        key: "Backspace",
        isComposing: false,
        keyCode: 8,
        isTrusted: true,
      } as KeyboardEvent),
    ).toBe(false);
  });

  it("treats stale native phase as idle once ProseMirror clears view.composing", () => {
    const state = createState().apply(
      createState().tr.setMeta("composerImePhaseTransition", {
        kind: "native",
        from: 1,
        to: 1,
        inCodeBlock: false,
        marks: [],
      }),
    );
    const { view } = createMockView(state, false);
    expect(getComposerImePhase(view.state).kind).toBe("native");
    expect(isComposerImeComposing(view)).toBe(false);

    view.composing = true;
    expect(isComposerImeComposing(view)).toBe(true);
  });
});
