import type { ServerProviderSkill } from "@t3tools/contracts/server";
import type { Editor } from "@tiptap/core";
import * as pmView from "@tiptap/pm/view";
import { createRef, type Ref, useImperativeHandle, useRef, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../test/render";

import {
  buildDocJson,
  serializeEditorDoc,
} from "@t3tools/client-runtime/composer-editor/rich-text-doc";
import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorHandle,
  type ComposerPromptEditorProps,
} from "../components/ComposerPromptEditorTiptap";

vi.mock(import("@t3tools/client-runtime/composer-editor/rich-text-doc"), async (original) => {
  const mod = await original();
  return {
    ...mod,
    buildDocJson: vi.fn(mod.buildDocJson),
  };
});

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
const REVIEW_SKILL: ServerProviderSkill = {
  name: "review",
  path: "/skills/review/SKILL.md",
  enabled: true,
};

interface HarnessControls {
  setExternal: (nextValue: string, nextCursor?: number) => void;
  setDraft: (nextDraftKey: string, nextValue: string) => void;
  setDisabledState: (nextDisabled: boolean, nextWorkspaceUnavailable?: boolean) => void;
  setSkills: (nextSkills: ReadonlyArray<ServerProviderSkill>) => void;
  getControlledValue: () => string;
}

function ComposerHarness({
  initialValue = "",
  initialDraftKey = "draft-1",
  initialSkills = [],
  richTextEnabled = true,
  onCommandKeyDown,
  withSendButton = false,
  withMenuButton = false,
  blurOnSend = false,
  controlsRef,
}: {
  initialValue?: string;
  initialDraftKey?: string;
  initialSkills?: ReadonlyArray<ServerProviderSkill>;
  richTextEnabled?: boolean;
  onCommandKeyDown?: ComposerPromptEditorProps["onCommandKeyDown"];
  withSendButton?: boolean;
  withMenuButton?: boolean;
  blurOnSend?: boolean;
  controlsRef: Ref<HarnessControls>;
}) {
  const editorRef = useRef<ComposerPromptEditorHandle>(null);
  const [draftKey, setDraftKey] = useState(initialDraftKey);
  const [skills, setSkills] = useState<ReadonlyArray<ServerProviderSkill>>(initialSkills);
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
    setSkills: (nextSkills) => {
      setSkills(nextSkills);
    },
    getControlledValue: () => prompt.value,
  }));

  return (
    <div>
      <ComposerPromptEditor
        editorRef={editorRef}
        value={prompt.value}
        cursor={prompt.cursor}
        draftKey={draftKey}
        richTextEnabled={richTextEnabled}
        contextRecords={new Map()}
        skills={skills}
        disabled={disabledState.disabled}
        workspaceUnavailable={disabledState.workspaceUnavailable}
        placeholder="Ask anything..."
        onChange={(nextValue, nextCursor) => {
          setPrompt({ value: nextValue, cursor: nextCursor });
        }}
        onPaste={() => {}}
        onCommandKeyDown={onCommandKeyDown ?? (() => false)}
      />
      {withSendButton ? (
        <button
          type="button"
          data-testid="mobile-send-btn"
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => {
            setPrompt({ value: "", cursor: 0 });
            if (blurOnSend && document.activeElement instanceof HTMLElement) {
              document.activeElement.blur();
            }
          }}
        >
          Send
        </button>
      ) : null}
      {withMenuButton ? (
        <button
          type="button"
          data-testid="menu-item-btn"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            setPrompt({ value: "@src/index.ts ", cursor: "@src/index.ts ".length });
          }}
        >
          @src/index.ts
        </button>
      ) : null}
    </div>
  );
}

function editorIn(container: HTMLElement): Editor {
  const element = container.querySelector<HTMLElement & { editor: Editor }>(".tiptap");
  if (!element) throw new Error("Composer did not mount");
  return element.editor;
}

async function mountComposer(options?: {
  initialValue?: string;
  initialSkills?: ReadonlyArray<ServerProviderSkill>;
  richTextEnabled?: boolean;
  onCommandKeyDown?: ComposerPromptEditorProps["onCommandKeyDown"];
  withSendButton?: boolean;
  withMenuButton?: boolean;
  blurOnSend?: boolean;
}) {
  const controlsRef = createRef<HarnessControls>();
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(
    await render(
      <ComposerHarness
        initialValue={options?.initialValue ?? ""}
        initialSkills={options?.initialSkills ?? []}
        richTextEnabled={options?.richTextEnabled ?? true}
        onCommandKeyDown={options?.onCommandKeyDown}
        withSendButton={options?.withSendButton ?? false}
        withMenuButton={options?.withMenuButton ?? false}
        blurOnSend={options?.blurOnSend ?? false}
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
      setSkills: (nextSkills: ReadonlyArray<ServerProviderSkill>) => {
        if (!controlsRef.current) throw new Error("Harness controls are not mounted");
        controlsRef.current.setSkills(nextSkills);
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

function endProseMirrorComposition(view: Editor["view"]): void {
  const endComposition = (pmView as { readonly __endComposition?: (v: Editor["view"]) => void })
    .__endComposition;
  if (!endComposition) throw new Error("Missing prosemirror-view __endComposition helper");
  endComposition(view);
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

    await sendComposition(session, "第一句，第二句");
    await vi.waitFor(() => {
      expect(readValue(editor)).toBe("第一句，第二句");
      expect(editor.state.doc.childCount).toBe(1);
    });

    await session.send("Input.insertText", { text: "第一句，第二句。" });
    await vi.waitFor(() => {
      expect(readValue(editor)).toBe("第一句，第二句。");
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

  it("applies external controlled value updates immediately mid-composition while deferring cursor-only syncs, and cleanly aborts on draft switch", async () => {
    await using screen = await mountComposer();
    const { editor } = screen;
    const session = cdp();

    await sendComposition(session, "今天天气", 2, 2);
    await vi.waitFor(() => {
      expect(readValue(editor)).toBe("今天天气");
      expect(editor.state.selection.from).toBe(3);
    });

    // Cursor-only sync with unchanged value defers so the IME caret is not yanked.
    await act(async () => {
      screen.controls.setExternal("今天天气", 4);
    });
    expect(editor.state.selection.from).toBe(3);

    await session.send("Input.insertText", { text: "今天天气" });
    await vi.waitFor(() => {
      expect(readValue(editor)).toBe("今天天气");
      expect(editor.view.composing).toBe(false);
    });

    // Real external value change (e.g. Send clear or stash restore) finalizes composition immediately.
    await sendComposition(session, "正在说");
    await vi.waitFor(() => expect(readValue(editor)).toBe("今天天气正在说"));

    await act(async () => {
      screen.controls.setExternal("外部更新");
    });
    await vi.waitFor(() => {
      expect(readValue(editor)).toBe("外部更新");
      expect(screen.controls.getControlledValue()).toBe("外部更新");
      expect(editor.view.composing).toBe(false);
    });

    await sendComposition(session, "第一句\n第二句");
    await vi.waitFor(() => expect(readValue(editor)).toBe("外部更新第一句\n第二句"));

    await act(async () => {
      screen.controls.setDraft("draft-2", "另一个线程的草稿");
    });
    await vi.waitFor(() => {
      expect(readValue(editor)).toBe("另一个线程的草稿");
      expect(editor.view.composing).toBe(false);
    });
  });

  it("clears single-line and multiline composing text when mobile Send keeps focus", async () => {
    {
      await using screen = await mountComposer({ withSendButton: true });
      const { editor } = screen;
      const session = cdp();

      await sendComposition(session, "我们在其他工作做好之后怎么设计");
      await vi.waitFor(() => expect(readValue(editor)).toBe("我们在其他工作做好之后怎么设计"));

      const sendButton = screen.container.querySelector<HTMLButtonElement>(
        '[data-testid="mobile-send-btn"]',
      )!;
      await userEvent.click(sendButton);

      await vi.waitFor(() => {
        expect(screen.controls.getControlledValue()).toBe("");
        expect(readValue(editor)).toBe("");
        expect(editor.view.composing).toBe(false);
      });
    }

    {
      await using screen = await mountComposer({ withSendButton: true });
      const { editor } = screen;
      const session = cdp();

      await sendComposition(session, "第一句\n第二句");
      await vi.waitFor(() => expect(readValue(editor)).toBe("第一句\n第二句"));

      const sendButton = screen.container.querySelector<HTMLButtonElement>(
        '[data-testid="mobile-send-btn"]',
      )!;
      await userEvent.click(sendButton);

      await vi.waitFor(() => {
        expect(screen.controls.getControlledValue()).toBe("");
        expect(readValue(editor)).toBe("");
        expect(editor.view.composing).toBe(false);
      });
    }
  });

  it("applies autocomplete menu selection immediately when clicked mid-composition", async () => {
    await using screen = await mountComposer({ withMenuButton: true });
    const { editor } = screen;
    const session = cdp();

    await sendComposition(session, "@src");
    await vi.waitFor(() => expect(readValue(editor)).toBe("@src"));

    const menuButton = screen.container.querySelector<HTMLButtonElement>(
      '[data-testid="menu-item-btn"]',
    )!;
    await userEvent.click(menuButton);

    await vi.waitFor(() => {
      expect(readValue(editor)).toBe("@src/index.ts ");
      expect(screen.controls.getControlledValue()).toBe("@src/index.ts ");
      expect(editor.view.composing).toBe(false);
    });
  });

  it("does not wedge when ProseMirror ends native composition without DOM compositionend", async () => {
    const endPaths: Array<{
      readonly name: string;
      readonly trigger: (editor: Editor) => Promise<void>;
    }> = [
      {
        name: "endComposition timeout",
        trigger: async (editor) => {
          await act(async () => {
            endProseMirrorComposition(editor.view);
          });
        },
      },
      {
        name: "touchstart",
        trigger: async (editor) => {
          await act(async () => {
            editor.view.dom.dispatchEvent(
              new Event("touchstart", { bubbles: true, cancelable: true }),
            );
          });
        },
      },
      {
        name: "contextmenu",
        trigger: async (editor) => {
          await act(async () => {
            editor.view.dom.dispatchEvent(
              new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
            );
          });
        },
      },
      {
        name: "toggleBold storedMarks",
        trigger: async (editor) => {
          await act(async () => {
            editor.commands.toggleBold();
          });
        },
      },
      {
        name: "mousedown inside editor",
        trigger: async (editor) => {
          const p = editor.view.dom.querySelector("p")!;
          const rect = p.getBoundingClientRect();
          await act(async () => {
            p.dispatchEvent(
              new MouseEvent("mousedown", {
                bubbles: true,
                cancelable: true,
                button: 0,
                clientX: Math.round(rect.left + 4),
                clientY: Math.round(rect.top + 4),
              }),
            );
          });
        },
      },
    ];

    for (const path of endPaths) {
      await using screen = await mountComposer({
        initialValue: "$review ",
        blurOnSend: true,
        withSendButton: true,
      });
      const { editor } = screen;
      const session = cdp();

      await act(async () => {
        editor.commands.focus("end");
      });
      await sendComposition(session, "你好");
      await vi.waitFor(() => expect(readValue(editor)).toBe("$review 你好"));

      await path.trigger(editor);

      // Skill reconciliation should proceed once ProseMirror ends native composition.
      await act(async () => {
        screen.controls.setSkills([REVIEW_SKILL]);
      });
      await vi.waitFor(() => {
        let hasSkillChip = false;
        editor.state.doc.descendants((node) => {
          if (node.type.name === "composer-skill") hasSkillChip = true;
        });
        expect(hasSkillChip, path.name).toBe(true);
      });

      // Clearing via Send should succeed immediately.
      const sendButton = screen.container.querySelector<HTMLButtonElement>(
        '[data-testid="mobile-send-btn"]',
      )!;
      await userEvent.click(sendButton);
      await vi.waitFor(() => {
        expect(readValue(editor), path.name).toBe("");
        expect(screen.controls.getControlledValue(), path.name).toBe("");
      });
    }
  });

  it("clears composing state when disabled toggles mid-composition so attributes and dictation commits apply", async () => {
    await using screen = await mountComposer();
    const { editor } = screen;
    const session = cdp();

    await sendComposition(session, "前面");
    await vi.waitFor(() => expect(readValue(editor)).toBe("前面"));

    await act(async () => {
      screen.controls.setDisabledState(true, true);
    });
    await vi.waitFor(() => {
      expect(editor.isEditable).toBe(false);
      expect(editor.view.composing).toBe(false);
      expect(editor.view.dom.getAttribute("aria-readonly")).toBe("true");
      expect(editor.view.dom.getAttribute("data-workspace-unavailable")).toBe("true");
    });

    await act(async () => {
      screen.controls.setDisabledState(false, false);
      screen.controls.setExternal("前面 语音转录");
    });
    await vi.waitFor(() => {
      expect(editor.isEditable).toBe(true);
      expect(readValue(editor)).toBe("前面 语音转录");
      expect(screen.controls.getControlledValue()).toBe("前面 语音转录");
      expect(editor.view.dom.getAttribute("data-workspace-unavailable")).toBeNull();
    });
  });

  it("does not swallow readDOMChange synthetic Backspace or Enter after single-line composition ends", async () => {
    // Synthetic Backspace across paragraphs (Android cross-block deletion)
    {
      await using screen = await mountComposer({ initialValue: "first\nsecond" });
      const { editor } = screen;
      const session = cdp();

      await act(async () => {
        editor.commands.setTextSelection(8);
      });
      await sendComposition(session, "a");
      await vi.waitFor(() => expect(readValue(editor)).toBe("first\nasecond"));
      await act(async () => {
        endProseMirrorComposition(editor.view);
        editor.commands.setTextSelection(8);
      });

      await act(async () => {
        const paragraphs = editor.view.dom.querySelectorAll("p");
        const first = paragraphs[0]!;
        const second = paragraphs[1]!;
        first.append(...Array.from(second.childNodes));
        second.remove();
        window.getSelection()?.collapse(first.firstChild!, 5);
      });
      await vi.waitFor(() => expect(readValue(editor)).toBe("firstasecond"));
    }

    // Synthetic Enter block split (Android/iOS soft-keyboard Enter)
    {
      let enterSubmits = 0;
      await using screen = await mountComposer({
        initialValue: "hello",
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

      await act(async () => {
        editor.commands.focus("end");
      });
      await sendComposition(session, "world");
      await vi.waitFor(() => expect(readValue(editor)).toBe("helloworld"));
      await act(async () => {
        endProseMirrorComposition(editor.view);
      });

      await act(async () => {
        const nextParagraph = document.createElement("p");
        nextParagraph.appendChild(document.createElement("br"));
        editor.view.dom.appendChild(nextParagraph);
        window.getSelection()?.collapse(nextParagraph, 0);
      });
      await vi.waitFor(() => expect(enterSubmits).toBe(1));
    }
  });

  it("preserves managed multiline text when followed by keyCode 229 punctuation, emoji insertText, or a new single-line utterance", async () => {
    // Soft-keyboard keydown(229) + insertText punctuation
    {
      await using screen = await mountComposer();
      const { editor } = screen;
      const session = cdp();

      await sendComposition(session, "第一句\n第二句");
      await vi.waitFor(() => expect(readValue(editor)).toBe("第一句\n第二句"));

      await act(async () => {
        editor.view.dom.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Unidentified", keyCode: 229, bubbles: true }),
        );
      });
      await session.send("Input.insertText", { text: "。" });
      await vi.waitFor(() => expect(readValue(editor)).toBe("第一句\n第二句。"));
    }

    // Direct emoji insertText without keydown
    {
      await using screen = await mountComposer();
      const { editor } = screen;
      const session = cdp();

      await sendComposition(session, "第一句\n第二句");
      await vi.waitFor(() => expect(readValue(editor)).toBe("第一句\n第二句"));

      await session.send("Input.insertText", { text: "😊" });
      await vi.waitFor(() => expect(readValue(editor)).toBe("第一句\n第二句😊"));
    }

    // New unrelated single-line utterance after silent multiline end
    {
      await using screen = await mountComposer();
      const { editor } = screen;
      const session = cdp();

      await sendComposition(session, "第一句\n第二句");
      await vi.waitFor(() => expect(readValue(editor)).toBe("第一句\n第二句"));

      await sendComposition(session, "你好");
      await session.send("Input.insertText", { text: "你好" });
      await vi.waitFor(() => {
        expect(readValue(editor)).toBe("第一句\n第二句你好");
        expect(editor.view.composing).toBe(false);
      });
    }
  });

  it("handles multiline dictation of Markdown lists, inside existing list items, and word re-composition", async () => {
    // Dictating a new bullet list
    {
      await using screen = await mountComposer();
      const { editor } = screen;
      const session = cdp();

      await sendComposition(session, "- 第一项\n");
      await vi.waitFor(() => expect(readValue(editor)).toBe("- 第一项\n"));

      await sendComposition(session, "- 第一项\n- 第二项");
      await vi.waitFor(() => expect(readValue(editor)).toBe("- 第一项\n- 第二项"));

      await session.send("Input.insertText", { text: "- 第一项\n- 第二项" });
      await vi.waitFor(() => {
        expect(readValue(editor)).toBe("- 第一项\n- 第二项");
        expect(editor.view.composing).toBe(false);
      });
    }

    // Dictating multiline text inside an existing bullet list item
    {
      await using screen = await mountComposer({ initialValue: "- 现有列表项" });
      const { editor } = screen;
      const session = cdp();

      await act(async () => {
        editor.commands.focus("end");
      });
      await sendComposition(session, "补充\n第二行");
      await vi.waitFor(() => expect(readValue(editor)).toBe("- 现有列表项补充\n第二行"));

      await sendComposition(session, "补充\n第二行\n第三行");
      await vi.waitFor(() => expect(readValue(editor)).toBe("- 现有列表项补充\n第二行\n第三行"));

      await session.send("Input.insertText", { text: "补充\n第二行\n第三行。" });
      await vi.waitFor(() => {
        expect(readValue(editor)).toBe("- 现有列表项补充\n第二行\n第三行。");
        expect(editor.view.composing).toBe(false);
      });
    }

    // Word re-composition transitioning to multiline without duplicating the existing word
    {
      await using screen = await mountComposer({ initialValue: "hello" });
      const { editor } = screen;

      await act(async () => {
        editor.commands.focus("end");
      });
      await act(async () => {
        editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart", { data: "hello" }));
        editor.view.dom.dispatchEvent(
          new CompositionEvent("compositionupdate", { data: "hello\nworld" }),
        );
      });
      await vi.waitFor(() => expect(readValue(editor)).toBe("hello\nworld"));
    }
  });

  it("flushes deferred attributes and syncs on compositionend even without a prior compositionstart", async () => {
    await using screen = await mountComposer({ initialValue: "$review " });
    const { editor } = screen;

    await act(async () => {
      editor.view.dom.dispatchEvent(new CompositionEvent("compositionupdate", { data: "a" }));
    });
    await act(async () => {
      screen.controls.setSkills([REVIEW_SKILL]);
    });

    await act(async () => {
      editor.view.dom.dispatchEvent(new CompositionEvent("compositionend", { data: "a" }));
    });
    await vi.waitFor(() => {
      let hasSkillChip = false;
      editor.state.doc.descendants((node) => {
        if (node.type.name === "composer-skill") hasSkillChip = true;
      });
      expect(hasSkillChip).toBe(true);
    });
  });

  it("keeps multiline composition and deferred idle syncs working after switching drafts", async () => {
    await using screen = await mountComposer({ initialValue: "草稿一" });
    const { editor } = screen;
    const session = cdp();

    // Switch drafts (triggers EditorView.updateState with a fresh plugin array).
    await act(async () => {
      screen.controls.setDraft("draft-2", "$review ");
    });
    await vi.waitFor(() => expect(readValue(editor)).toBe("$review "));
    await act(async () => {
      editor.commands.focus("end");
    });

    // Multiline composition after draft switch must reconcile via a live channel.
    await sendComposition(session, "第一行\n第二行");
    await vi.waitFor(() => expect(readValue(editor)).toBe("$review 第一行\n第二行"));

    // Deferred skill reconciliation during composition must still flush when composition finishes.
    await act(async () => {
      screen.controls.setSkills([REVIEW_SKILL]);
    });
    await session.send("Input.insertText", { text: "第一行\n第二行。" });
    await vi.waitFor(() => {
      expect(readValue(editor)).toBe("$review 第一行\n第二行。");
      let hasSkillChip = false;
      editor.state.doc.descendants((node) => {
        if (node.type.name === "composer-skill") hasSkillChip = true;
      });
      expect(hasSkillChip).toBe(true);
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

  it("does not duplicate multiline dictation when keyCode 229 keydown precedes continuation frames and commit", async () => {
    const dispatchKey229 = async (editor: Editor) => {
      await act(async () => {
        editor.view.dom.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Unidentified", keyCode: 229, bubbles: true }),
        );
      });
    };

    // Single keydown 229 before a multiline continuation frame
    {
      await using screen = await mountComposer();
      const { editor } = screen;
      const session = cdp();

      await sendComposition(session, "第一句\n第二句");
      await vi.waitFor(() => expect(readValue(editor)).toBe("第一句\n第二句"));

      await dispatchKey229(editor);
      await sendComposition(session, "第一句\n第二句\n第三句");
      await vi.waitFor(() => expect(readValue(editor)).toBe("第一句\n第二句\n第三句"));

      await dispatchKey229(editor);
      await session.send("Input.insertText", { text: "第一句\n第二句\n第三句。" });
      await vi.waitFor(() => {
        expect(readValue(editor)).toBe("第一句\n第二句\n第三句。");
        expect(editor.view.composing).toBe(false);
      });
    }

    // keydown 229 before every streaming frame and final commit
    {
      await using screen = await mountComposer();
      const { editor } = screen;
      const session = cdp();

      await dispatchKey229(editor);
      await sendComposition(session, "第一句\n");
      await vi.waitFor(() => expect(readValue(editor)).toBe("第一句\n"));

      await dispatchKey229(editor);
      await sendComposition(session, "第一句\n第二句");
      await vi.waitFor(() => expect(readValue(editor)).toBe("第一句\n第二句"));

      await dispatchKey229(editor);
      await session.send("Input.insertText", { text: "第一句\n第二句。" });
      await vi.waitFor(() => {
        expect(readValue(editor)).toBe("第一句\n第二句。");
        expect(editor.view.composing).toBe(false);
      });
    }
  });

  it("preserves prior multiline text when a new utterance shares a bigram or single character", async () => {
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly first: string;
      readonly nextComposition: string;
      readonly nextCommit: string;
      readonly expected: string;
    }> = [
      {
        name: "Chinese utterance sharing prefix bigram",
        first: "我们开始\n然后呢",
        nextComposition: "我们继续",
        nextCommit: "我们继续。",
        expected: "我们开始\n然后呢我们继续。",
      },
      {
        name: "English utterance sharing bigram",
        first: "hello\nworld",
        nextComposition: " the end",
        nextCommit: " the end",
        expected: "hello\nworld the end",
      },
      {
        name: "single-character utterance matching prior char",
        first: "你好\n世界",
        nextComposition: "好",
        nextCommit: "好",
        expected: "你好\n世界好",
      },
    ];

    for (const testCase of cases) {
      await using screen = await mountComposer();
      const { editor } = screen;
      const session = cdp();

      await sendComposition(session, testCase.first);
      await vi.waitFor(() => expect(readValue(editor), testCase.name).toBe(testCase.first));

      await sendComposition(session, testCase.nextComposition);
      await session.send("Input.insertText", { text: testCase.nextCommit });
      await vi.waitFor(() => {
        expect(readValue(editor), testCase.name).toBe(testCase.expected);
        expect(screen.controls.getControlledValue(), testCase.name).toBe(testCase.expected);
        expect(editor.view.composing, testCase.name).toBe(false);
      });
    }

    // New utterance after silent multiline end that itself becomes multiline
    {
      await using screen = await mountComposer();
      const { editor } = screen;
      const session = cdp();

      await sendComposition(session, "第一句\n第二句");
      await vi.waitFor(() => expect(readValue(editor)).toBe("第一句\n第二句"));

      await sendComposition(session, "你好");
      await sendComposition(session, "你好\n世界");
      await session.send("Input.insertText", { text: "你好\n世界。" });
      await vi.waitFor(() => {
        expect(readValue(editor)).toBe("第一句\n第二句你好\n世界。");
        expect(screen.controls.getControlledValue()).toBe("第一句\n第二句你好\n世界。");
        expect(editor.view.composing).toBe(false);
      });
    }
  });

  it("replaces a short multiline draft when final insertText rewrites it into a single punctuated line", async () => {
    {
      await using screen = await mountComposer();
      const { editor } = screen;
      const session = cdp();

      await sendComposition(session, "嗯\n好");
      await vi.waitFor(() => expect(readValue(editor)).toBe("嗯\n好"));

      await session.send("Input.insertText", { text: "嗯，好。" });
      await vi.waitFor(() => {
        expect(readValue(editor)).toBe("嗯，好。");
        expect(screen.controls.getControlledValue()).toBe("嗯，好。");
        expect(editor.view.composing).toBe(false);
      });
    }

    {
      await using screen = await mountComposer();
      const { editor } = screen;
      const session = cdp();

      await sendComposition(session, "你好\n我想问");
      await vi.waitFor(() => expect(readValue(editor)).toBe("你好\n我想问"));

      await session.send("Input.insertText", { text: "您好，我想问一下。" });
      await vi.waitFor(() => {
        expect(readValue(editor)).toBe("您好，我想问一下。");
        expect(screen.controls.getControlledValue()).toBe("您好，我想问一下。");
        expect(editor.view.composing).toBe(false);
      });
    }
  });

  it("does not rebuild editor document JSON on every keystroke while typing into an existing draft", async () => {
    const longDraft = Array.from(
      { length: 200 },
      (_, index) => `line ${index} with **bold** and \`code\` text`,
    ).join("\n");
    await using screen = await mountComposer({ initialValue: longDraft });
    const { editor } = screen;
    await act(async () => {
      editor.commands.focus("end");
    });

    vi.mocked(buildDocJson).mockClear();
    await userEvent.keyboard("abcdefghijklmnopqrst");
    await vi.waitFor(() => expect(readValue(editor).endsWith("abcdefghijklmnopqrst")).toBe(true));
    expect(buildDocJson).not.toHaveBeenCalled();
  });
});
