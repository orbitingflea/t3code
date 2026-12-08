import type { Editor } from "@tiptap/core";
import { createRef, type Ref, useImperativeHandle, useRef, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../test/render";

import { serializeEditorDoc } from "~/composer-rich-text-doc";
import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorHandle,
  type ComposerPromptEditorProps,
} from "../components/ComposerPromptEditorTiptap";

vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig, DEFAULT_KEYBINDINGS } =
    await import("@t3tools/shared/keybindings");
  return {
    ...(await original()),
    primaryServerKeybindingsAtom: Atom.make(
      compileResolvedKeybindingsConfig([
        ...DEFAULT_KEYBINDINGS,
        { key: "mod+arrowup", command: "thread.previous" },
        { key: "mod+arrowdown", command: "thread.next" },
      ]),
    ),
  };
});

const CHIP = "[Seed · 2](t3-context://v1/thread/thread_seed)";

interface HarnessControls {
  setExternal: (nextValue: string, nextCursor?: number) => void;
  setDraft: (nextDraftKey: string, nextValue: string) => void;
  setDisabledState: (nextDisabled: boolean, nextWorkspaceUnavailable?: boolean) => void;
  getControlledValue: () => string;
}

function ComposerHarness({
  initialValue = "",
  initialDraftKey = "draft-1",
  richTextEnabled = true,
  onCommandKeyDown,
  controlsRef,
}: {
  initialValue?: string;
  initialDraftKey?: string;
  richTextEnabled?: boolean;
  onCommandKeyDown?: ComposerPromptEditorProps["onCommandKeyDown"];
  controlsRef: Ref<HarnessControls>;
}) {
  const editorRef = useRef<ComposerPromptEditorHandle>(null);
  const [draftKey, setDraftKey] = useState(initialDraftKey);
  const [prompt, setPrompt] = useState({ value: initialValue, cursor: initialValue.length });
  const [disabledState, setDisabledState] = useState({
    disabled: false,
    workspaceUnavailable: false,
  });

  useImperativeHandle(controlsRef, () => ({
    setExternal: (nextValue, nextCursor) => {
      setPrompt({ value: nextValue, cursor: nextCursor ?? nextValue.length });
    },
    setDraft: (nextDraftKey, nextValue) => {
      setDraftKey(nextDraftKey);
      setPrompt({ value: nextValue, cursor: nextValue.length });
    },
    setDisabledState: (nextDisabled, nextWorkspaceUnavailable = false) => {
      setDisabledState({
        disabled: nextDisabled,
        workspaceUnavailable: nextWorkspaceUnavailable,
      });
    },
    getControlledValue: () => prompt.value,
  }));

  return (
    <ComposerPromptEditor
      editorRef={editorRef}
      value={prompt.value}
      cursor={prompt.cursor}
      draftKey={draftKey}
      richTextEnabled={richTextEnabled}
      contextRecords={new Map()}
      skills={[]}
      disabled={disabledState.disabled}
      workspaceUnavailable={disabledState.workspaceUnavailable}
      placeholder="Ask anything..."
      onChange={(nextValue, nextCursor) => {
        setPrompt({ value: nextValue, cursor: nextCursor });
      }}
      onPaste={() => {}}
      onCommandKeyDown={onCommandKeyDown ?? (() => false)}
    />
  );
}

function editorIn(container: HTMLElement): Editor {
  const element = container.querySelector<HTMLElement & { editor: Editor }>(".tiptap");
  if (!element) throw new Error("Composer did not mount");
  return element.editor;
}

async function mountComposer(options?: {
  initialValue?: string;
  richTextEnabled?: boolean;
  onCommandKeyDown?: ComposerPromptEditorProps["onCommandKeyDown"];
}) {
  const controlsRef = createRef<HarnessControls>();
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(
    await render(
      <ComposerHarness
        initialValue={options?.initialValue ?? ""}
        richTextEnabled={options?.richTextEnabled ?? true}
        onCommandKeyDown={options?.onCommandKeyDown}
        controlsRef={controlsRef}
      />,
    ),
  );
  const editor = editorIn(screen.container);
  await act(async () => {
    editor.view.focus();
  });
  await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
  const environment = stack.move();
  return Object.assign(screen, {
    [Symbol.asyncDispose]: () => environment.disposeAsync(),
    editor,
    controls: {
      setExternal: (nextValue: string, nextCursor?: number) => {
        if (!controlsRef.current) throw new Error("Harness controls are not mounted");
        controlsRef.current.setExternal(nextValue, nextCursor);
      },
      setDraft: (nextDraftKey: string, nextValue: string) => {
        if (!controlsRef.current) throw new Error("Harness controls are not mounted");
        controlsRef.current.setDraft(nextDraftKey, nextValue);
      },
      setDisabledState: (nextDisabled: boolean, nextWorkspaceUnavailable = false) => {
        if (!controlsRef.current) throw new Error("Harness controls are not mounted");
        controlsRef.current.setDisabledState(nextDisabled, nextWorkspaceUnavailable);
      },
      getControlledValue: () => {
        if (!controlsRef.current) throw new Error("Harness controls are not mounted");
        return controlsRef.current.getControlledValue();
      },
    },
  });
}

function readValue(editor: Editor): string {
  return serializeEditorDoc(editor.state.doc).value;
}

async function sendComposition(
  session: ReturnType<typeof cdp>,
  text: string,
  selectionStart = text.length,
  selectionEnd = text.length,
) {
  await session.send("Input.imeSetComposition", {
    text,
    selectionStart,
    selectionEnd,
  });
}

describe("web composer multiline and streaming IME composition", () => {
  it("streams multiline voice dictation with trailing newlines without duplication and supports Enter and 1-step undo", async () => {
    let enterSubmits = 0;
    await using screen = await mountComposer({
      onCommandKeyDown: (key) => {
        if (key === "Enter") {
          enterSubmits += 1;
          return true;
        }
        return false;
      },
    });
    const { editor } = screen;
    const session = cdp();

    await sendComposition(session, "第一句\n");
    await vi.waitFor(() => expect(readValue(editor)).toBe("第一句\n"));
    expect(enterSubmits).toBe(0);

    await sendComposition(session, "第一句\n第二句\n");
    await vi.waitFor(() => expect(readValue(editor)).toBe("第一句\n第二句\n"));

    await sendComposition(session, "第一句\n第二句\n第三句");
    await vi.waitFor(() => expect(readValue(editor)).toBe("第一句\n第二句\n第三句"));

    await session.send("Input.insertText", { text: "第一句\n第二句\n第三句。" });
    await vi.waitFor(() => {
      expect(readValue(editor)).toBe("第一句\n第二句\n第三句。");
      expect(screen.controls.getControlledValue()).toBe("第一句\n第二句\n第三句。");
      expect(editor.view.composing).toBe(false);
    });
    expect(enterSubmits).toBe(0);

    await userEvent.keyboard("{Enter}");
    expect(enterSubmits).toBe(1);

    await act(async () => {
      editor.commands.undo();
    });
    await vi.waitFor(() => expect(readValue(editor)).toBe(""));
  });

  it("handles single-line to multiline transitions with streaming rewrites", async () => {
    await using screen = await mountComposer();
    const { editor } = screen;
    const session = cdp();

    await sendComposition(session, "你好");
    await vi.waitFor(() => expect(readValue(editor)).toBe("你好"));

    await sendComposition(session, "你好\n我");
    await vi.waitFor(() => expect(readValue(editor)).toBe("你好\n我"));

    await sendComposition(session, "你好\n我想问");
    await vi.waitFor(() => expect(readValue(editor)).toBe("你好\n我想问"));

    await sendComposition(session, "您好\n我想问一下");
    await vi.waitFor(() => expect(readValue(editor)).toBe("您好\n我想问一下"));

    await session.send("Input.insertText", { text: "您好，\n我想问一下。" });
    await vi.waitFor(() => {
      expect(readValue(editor)).toBe("您好，\n我想问一下。");
      expect(editor.view.composing).toBe(false);
    });
  });

  it("does not submit on synthetic Enter when single-line composition gains a trailing newline", async () => {
    let enterSubmits = 0;
    await using screen = await mountComposer({
      onCommandKeyDown: (key) => {
        if (key === "Enter") {
          enterSubmits += 1;
          return true;
        }
        return false;
      },
    });
    const { editor } = screen;
    const session = cdp();

    await sendComposition(session, "第一句");
    await vi.waitFor(() => expect(readValue(editor)).toBe("第一句"));

    await sendComposition(session, "第一句\n");
    await vi.waitFor(() => expect(readValue(editor)).toBe("第一句\n"));
    expect(enterSubmits).toBe(0);

    await sendComposition(session, "第一句\n第二句");
    await vi.waitFor(() => expect(readValue(editor)).toBe("第一句\n第二句"));

    await session.send("Input.insertText", { text: "第一句\n第二句。" });
    await vi.waitFor(() => {
      expect(readValue(editor)).toBe("第一句\n第二句。");
      expect(editor.view.composing).toBe(false);
    });
    expect(enterSubmits).toBe(0);
  });

  it("handles multiline composition collapsing back to a single line", async () => {
    await using screen = await mountComposer();
    const { editor } = screen;
    const session = cdp();

    await sendComposition(session, "第一句\n第二句");
    await vi.waitFor(() => expect(readValue(editor)).toBe("第一句\n第二句"));

    await sendComposition(session, "合并成一句");
    await vi.waitFor(() => expect(readValue(editor)).toBe("合并成一句"));

    await session.send("Input.insertText", { text: "合并成一句。" });
    await vi.waitFor(() => {
      expect(readValue(editor)).toBe("合并成一句。");
      expect(editor.view.composing).toBe(false);
    });
  });

  it("inserts multiline composition in the middle of an existing paragraph", async () => {
    await using screen = await mountComposer({ initialValue: "前面后面" });
    const { editor } = screen;
    await act(async () => {
      editor.commands.setTextSelection(3);
    });
    const session = cdp();

    await sendComposition(session, "第一句\n");
    await vi.waitFor(() => expect(readValue(editor)).toBe("前面第一句\n后面"));

    await sendComposition(session, "第一句\n第二句\n");
    await vi.waitFor(() => expect(readValue(editor)).toBe("前面第一句\n第二句\n后面"));

    await sendComposition(session, "第一句\n第二句\n第三句");
    await vi.waitFor(() => expect(readValue(editor)).toBe("前面第一句\n第二句\n第三句后面"));

    await session.send("Input.insertText", { text: "第一句\n第二句\n第三句。" });
    await vi.waitFor(() => {
      expect(readValue(editor)).toBe("前面第一句\n第二句\n第三句。后面");
      expect(editor.view.composing).toBe(false);
    });
  });

  it("inserts multiline composition immediately after an inline chip", async () => {
    await using screen = await mountComposer({ initialValue: `前面${CHIP}后面` });
    const { editor } = screen;
    await act(async () => {
      editor.commands.setTextSelection(4);
    });
    const session = cdp();

    await sendComposition(session, "你好");
    await vi.waitFor(() => expect(readValue(editor)).toBe(`前面${CHIP}你好后面`));

    await sendComposition(session, "你好\n我");
    await vi.waitFor(() => expect(readValue(editor)).toBe(`前面${CHIP}你好\n我后面`));

    await sendComposition(session, "您好\n我想问一下");
    await vi.waitFor(() => expect(readValue(editor)).toBe(`前面${CHIP}您好\n我想问一下后面`));

    await session.send("Input.insertText", { text: "您好，\n我想问一下。" });
    await vi.waitFor(() => {
      expect(readValue(editor)).toBe(`前面${CHIP}您好，\n我想问一下。后面`);
      expect(editor.view.composing).toBe(false);
    });
  });

  it("replaces a plain text selection with multiline composition", async () => {
    await using screen = await mountComposer({ initialValue: "前面选中文本后面" });
    const { editor } = screen;
    await act(async () => {
      editor.commands.setTextSelection({ from: 3, to: 7 });
    });
    const session = cdp();

    await sendComposition(session, "第一行\n第二行");
    await vi.waitFor(() => expect(readValue(editor)).toBe("前面第一行\n第二行后面"));

    await session.send("Input.insertText", { text: "第一行\n第二行。" });
    await vi.waitFor(() => {
      expect(readValue(editor)).toBe("前面第一行\n第二行。后面");
      expect(editor.view.composing).toBe(false);
    });
  });

  it("replaces a chip-bounded selection with multiline composition", async () => {
    await using screen = await mountComposer({ initialValue: `LEFT${CHIP} RIGHT` });
    const { editor } = screen;
    await act(async () => {
      editor.commands.setTextSelection({ from: 2, to: 7 });
    });
    const session = cdp();

    await sendComposition(session, "第一行\n第二行");
    await vi.waitFor(() => expect(readValue(editor)).toBe("L第一行\n第二行RIGHT"));

    await session.send("Input.insertText", { text: "第一行\n第二行。" });
    await vi.waitFor(() => {
      expect(readValue(editor)).toBe("L第一行\n第二行。RIGHT");
      expect(editor.view.composing).toBe(false);
    });
  });

  it("handles multiline composition inside a fenced code block", async () => {
    await using screen = await mountComposer({ initialValue: "```ts\nconst a = 1;\n```" });
    const { editor } = screen;
    await act(async () => {
      editor.commands.setTextSelection(13);
    });
    const session = cdp();

    await sendComposition(session, "第一行\n");
    await vi.waitFor(() => expect(readValue(editor)).toBe("```ts\nconst a = 1;第一行\n\n```"));

    await sendComposition(session, "第一行\n第二行");
    await vi.waitFor(() =>
      expect(readValue(editor)).toBe("```ts\nconst a = 1;第一行\n第二行\n```"),
    );

    await session.send("Input.insertText", { text: "第一行\n第二行。" });
    await vi.waitFor(() => {
      expect(readValue(editor)).toBe("```ts\nconst a = 1;第一行\n第二行。\n```");
      expect(editor.view.composing).toBe(false);
    });
  });

  it("handles back-to-back multiline, single-line, and multiline utterances", async () => {
    await using screen = await mountComposer();
    const { editor } = screen;
    const session = cdp();

    await sendComposition(session, "第一段\n第二段");
    await vi.waitFor(() => expect(readValue(editor)).toBe("第一段\n第二段"));
    await session.send("Input.insertText", { text: "第一段\n第二段。" });
    await vi.waitFor(() => expect(readValue(editor)).toBe("第一段\n第二段。"));

    await sendComposition(session, "第三句");
    await vi.waitFor(() => expect(readValue(editor)).toBe("第一段\n第二段。第三句"));
    await session.send("Input.insertText", { text: "第三句。" });
    await vi.waitFor(() => expect(readValue(editor)).toBe("第一段\n第二段。第三句。"));

    await sendComposition(session, "第四段\n第五段");
    await vi.waitFor(() =>
      expect(readValue(editor)).toBe("第一段\n第二段。第三句。第四段\n第五段"),
    );
    await session.send("Input.insertText", { text: "第四段\n第五段。" });
    await vi.waitFor(() => {
      expect(readValue(editor)).toBe("第一段\n第二段。第三句。第四段\n第五段。");
      expect(editor.view.composing).toBe(false);
    });
  });

  it("finalizes managed multiline composition when interrupted by Backspace and typing", async () => {
    await using screen = await mountComposer();
    const { editor } = screen;
    const session = cdp();

    await sendComposition(session, "第一句\n第二句");
    await vi.waitFor(() => expect(readValue(editor)).toBe("第一句\n第二句"));

    await userEvent.keyboard("{Backspace}");
    await vi.waitFor(() => {
      expect(readValue(editor)).toBe("第一句\n第二");
      expect(editor.view.composing).toBe(false);
    });

    await userEvent.keyboard("X");
    await vi.waitFor(() => expect(readValue(editor)).toBe("第一句\n第二X"));
  });

  it("streams single-line voice dictation and single-line chip-bounded replacement cleanly", async () => {
    await using screen = await mountComposer();
    const { editor } = screen;
    const session = cdp();

    await sendComposition(session, "今");
    await sendComposition(session, "今天");
    await sendComposition(session, "今天天气");
    await session.send("Input.insertText", { text: "今天天气很好。" });
    await vi.waitFor(() => {
      expect(readValue(editor)).toBe("今天天气很好。");
      expect(editor.view.composing).toBe(false);
    });

    await using chipScreen = await mountComposer({ initialValue: `LEFT${CHIP} RIGHT` });
    const chipEditor = chipScreen.editor;
    await act(async () => {
      chipEditor.commands.setTextSelection({ from: 2, to: 7 });
    });
    for (const text of ["u", "u3", "u30", "u304", "u3042"]) {
      await sendComposition(session, text);
    }
    await session.send("Input.insertText", { text: "あ" });
    await vi.waitFor(() => {
      expect(readValue(chipEditor)).toBe("LあRIGHT");
      expect(chipEditor.view.composing).toBe(false);
    });
  });

  it("finalizes managed multiline composition on blur", async () => {
    await using screen = await mountComposer();
    const { editor } = screen;
    const session = cdp();

    await sendComposition(session, "第一行\n第二行");
    await vi.waitFor(() => expect(readValue(editor)).toBe("第一行\n第二行"));

    await act(async () => {
      editor.view.dom.blur();
    });
    await vi.waitFor(() => {
      expect(readValue(editor)).toBe("第一行\n第二行");
      expect(editor.view.composing).toBe(false);
    });
  });

  it("handles zero-delay rapid multiline streaming followed immediately by commit", async () => {
    await using screen = await mountComposer();
    const { editor } = screen;
    const session = cdp();

    for (const text of ["第一句\n", "第一句\n第二句\n", "第一句\n第二句\n第三句"]) {
      await sendComposition(session, text);
    }
    await session.send("Input.insertText", { text: "第一句\n第二句\n第三句。" });

    await vi.waitFor(() => {
      expect(readValue(editor)).toBe("第一句\n第二句\n第三句。");
      expect(editor.view.composing).toBe(false);
    });
  });

  it("preserves mid-composition caret offsets during single-line IME composition", async () => {
    await using screen = await mountComposer();
    const { editor } = screen;
    const session = cdp();

    await sendComposition(session, "今", 0, 0);
    await vi.waitFor(() => {
      expect(readValue(editor)).toBe("今");
      expect(editor.state.selection.from).toBe(1);
      expect(editor.state.selection.to).toBe(1);
    });

    await sendComposition(session, "今天", 2, 2);
    await sendComposition(session, "今天天气", 2, 2);
    await vi.waitFor(() => {
      expect(readValue(editor)).toBe("今天天气");
      expect(editor.state.selection.from).toBe(3);
      expect(editor.state.selection.to).toBe(3);
    });

    await session.send("Input.insertText", { text: "今天天气" });
    await vi.waitFor(() => {
      expect(readValue(editor)).toBe("今天天气");
      expect(editor.view.composing).toBe(false);
    });
  });

  it("defers external controlled updates mid-composition and cleanly aborts on draft switch", async () => {
    await using screen = await mountComposer();
    const { editor } = screen;
    const session = cdp();

    await sendComposition(session, "正在说");
    await vi.waitFor(() => expect(readValue(editor)).toBe("正在说"));

    await act(async () => {
      screen.controls.setExternal("外部更新");
    });
    expect(readValue(editor)).toBe("正在说");

    await session.send("Input.insertText", { text: "正在说话" });
    await vi.waitFor(() => {
      expect(readValue(editor)).toBe("正在说话");
      expect(editor.view.composing).toBe(false);
    });

    await sendComposition(session, "第一句\n第二句");
    await vi.waitFor(() => expect(readValue(editor)).toBe("正在说话第一句\n第二句"));

    await act(async () => {
      screen.controls.setDraft("draft-2", "另一个线程的草稿");
    });
    await vi.waitFor(() => {
      expect(readValue(editor)).toBe("另一个线程的草稿");
      expect(editor.view.composing).toBe(false);
    });
  });

  it("handles direct multiline insertText with no prior composition", async () => {
    await using screen = await mountComposer({ initialValue: "前面后面" });
    const { editor } = screen;
    await act(async () => {
      editor.commands.setTextSelection(3);
    });
    const session = cdp();

    await session.send("Input.insertText", { text: "直接第一行\n直接第二行。" });
    await vi.waitFor(() => {
      expect(readValue(editor)).toBe("前面直接第一行\n直接第二行。后面");
      expect(editor.view.composing).toBe(false);
    });
  });

  it("preserves updated editor DOM attributes when disabled and workspaceUnavailable toggle", async () => {
    await using screen = await mountComposer({ initialValue: "" });
    const { editor } = screen;
    expect(editor.view.dom.getAttribute("data-workspace-unavailable")).toBeNull();

    await act(async () => {
      screen.controls.setDisabledState(true, true);
    });
    await vi.waitFor(() => {
      expect(editor.isEditable).toBe(false);
      expect(editor.view.dom.getAttribute("data-workspace-unavailable")).toBe("true");
    });

    await act(async () => {
      screen.controls.setDisabledState(false, false);
    });
    await vi.waitFor(() => {
      expect(editor.isEditable).toBe(true);
      expect(editor.view.dom.getAttribute("data-workspace-unavailable")).toBeNull();
    });
  });
});
