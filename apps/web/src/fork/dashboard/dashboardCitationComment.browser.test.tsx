import {
  type AssistantCitation,
  EnvironmentId,
  MessageId,
  type TaskDashboardSnapshot,
  ThreadId,
} from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { type ComponentProps, createRef, type RefObject, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorHandle,
} from "../../components/ComposerPromptEditorTiptap";
import { RightPanelSheet } from "../../components/RightPanelSheet";
import { findAssistantCitationSourceAnchor } from "../../lib/assistantTextSelection";
import { act, render } from "../../../test/render";
import { TaskDashboardBoard } from "./TaskDashboardPanel";

const threadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};

const quoteOf = (messageId: string): AssistantCitation => ({
  version: 1,
  ...threadRef,
  messageId: MessageId.make(messageId),
  text: "Pick A",
  start: 0,
  end: 6,
  prefix: "",
  suffix: "",
});

const dashboard: TaskDashboardSnapshot = {
  configured: true,
  tasks: [
    {
      id: "t-1",
      title: "Choose rollout plan",
      state: "todo",
      projects: ["core"],
      threadKey: null,
      status: null,
      ask: null,
      createdAt: "2026-11-29T01:00:00Z",
      updatedAt: "2026-11-29T02:00:00Z",
      body: "Pick A or B before deploy.",
    },
  ],
};

function Composer(props: {
  readonly quote: AssistantCitation;
  readonly layout: "side panel" | "sheet" | "side panel, inert composer";
  readonly editorRef: RefObject<ComposerPromptEditorHandle | null>;
  readonly onCloseSheet: () => void;
}) {
  const [prompt, setPrompt] = useState(`See ${serializeAssistantCitation(props.quote)} `);
  const [cursor, setCursor] = useState(0);
  const dashboardQuote = props.quote.messageId.startsWith("dashboard-task-");
  const editor = (
    <ComposerPromptEditor
      editorRef={props.editorRef}
      value={prompt}
      cursor={cursor}
      contextRecords={new Map()}
      skills={[]}
      disabled={false}
      placeholder=""
      onChange={(nextPrompt, nextCursor) => {
        setPrompt(nextPrompt);
        setCursor(nextCursor);
      }}
      onCitationDraftSave={(replacedValue, savedValue) => {
        if (replacedValue === prompt) setPrompt(savedValue);
      }}
      onCitationSubmitAndSend={() => {
        setPrompt("");
        return true;
      }}
      onPaste={() => {}}
    />
  );
  const board = (
    <TaskDashboardBoard
      threadRef={threadRef}
      dashboard={dashboard}
      initialExpandedIds={["t-1"]}
      onCite={() => true}
    />
  );
  return (
    <>
      {dashboardQuote ? null : (
        <div data-assistant-citation-viewport="">
          <p
            data-assistant-citation-source={props.quote.messageId}
            data-assistant-citation-environment={threadRef.environmentId}
            data-assistant-citation-thread={threadRef.threadId}
          >
            Pick A or B
          </p>
        </div>
      )}
      <output data-prompt={prompt} />
      {props.layout === "side panel, inert composer" ? <div inert>{editor}</div> : editor}
      {!dashboardQuote ? null : props.layout === "sheet" ? (
        <RightPanelSheet animationDurationMs={0} open onClose={props.onCloseSheet}>
          {board}
        </RightPanelSheet>
      ) : (
        board
      )}
    </>
  );
}

const focusIn = {
  card: () => document.querySelector<HTMLElement>('[data-task-id="t-1"]')!,
  composer: () => document.querySelector<HTMLElement>(".ProseMirror")!,
};

async function renderComposer(
  quote: AssistantCitation,
  layout: ComponentProps<typeof Composer>["layout"],
) {
  const editorRef = createRef<ComposerPromptEditorHandle>();
  const onCloseSheet = vi.fn();
  const composer = (key: string) => (
    <Composer
      key={key}
      quote={quote}
      layout={layout}
      editorRef={editorRef}
      onCloseSheet={onCloseSheet}
    />
  );
  const screen = await render(null);
  const prompt = () => screen.container.querySelector("output")!.dataset.prompt;
  /** Mounts a composer under `key`, so the quote is fresh, and opens its comment box. */
  const openComment = async (key: string) => {
    await screen.rerender(composer(key));
    if (layout === "sheet") {
      await vi.waitFor(() =>
        expect(page.getByRole("dialog").element().contains(document.activeElement)).toBe(true),
      );
    }
    const sourceAnchor = await vi.waitFor(() => {
      const anchor = findAssistantCitationSourceAnchor(document, quote);
      expect(anchor).not.toBeNull();
      return anchor!;
    });
    await act(async () =>
      editorRef.current?.requestCitationComment({
        previousValue: "See ",
        value: prompt()!,
        citationStart: "See ".length,
        sourceAnchor,
        insertedSpaces: { before: false, after: true },
      }),
    );
    await expect.element(page.getByLabelText("Comment on selected text")).toHaveFocus();
  };
  return { ...screen, prompt, openComment, onCloseSheet };
}

describe("closing a fresh quote's comment box", () => {
  it.each([
    {
      source: "a Dashboard task in the side panel",
      messageId: "dashboard-task-t-1",
      layout: "side panel",
      afterSave: "composer",
      afterEscape: "card",
    },
    {
      source: "a Dashboard task in the sheet",
      messageId: "dashboard-task-t-1",
      layout: "sheet",
      afterSave: "card",
      afterEscape: "card",
    },
    {
      source: "a Dashboard task in the side panel while the composer is inert",
      messageId: "dashboard-task-t-1",
      layout: "side panel, inert composer",
      afterSave: "card",
      afterEscape: "card",
    },
    {
      source: "a message",
      messageId: "message-1",
      layout: "side panel",
      afterSave: "composer",
      afterEscape: "composer",
    },
  ] as const)(
    "on $source gives focus to the $afterSave after Enter or Save, and to the $afterEscape after Escape, which drops the quote",
    async ({ messageId, layout, afterSave, afterEscape }) => {
      const quote = quoteOf(messageId);
      await using screen = await renderComposer(quote, layout);

      for (const save of ["Enter", "Save button"] as const) {
        await screen.openComment(save);
        await userEvent.keyboard("A, please");
        if (save === "Enter") await userEvent.keyboard("{Enter}");
        else await page.getByRole("button", { name: "Save", exact: true }).click();
        await vi.waitFor(() => expect(document.activeElement).toBe(focusIn[afterSave]()));
        expect(screen.prompt()).toContain("comment=A%2C+please");
        if (afterSave === "composer") {
          await userEvent.keyboard("xyz");
          await vi.waitFor(() =>
            expect(screen.prompt()).toContain(
              `${serializeAssistantCitation({ ...quote, comment: "A, please" })} xyz`,
            ),
          );
        }
      }

      await screen.openComment("Escape");
      await userEvent.keyboard("{Escape}");
      await vi.waitFor(() => expect(document.activeElement).toBe(focusIn[afterEscape]()));
      expect(screen.prompt()).not.toContain("t3-citation");
      expect(screen.onCloseSheet).not.toHaveBeenCalled();
    },
  );
});

describe("saving a quote's comment and sending the message", () => {
  it.each([
    { source: "a Dashboard task in the side panel", layout: "side panel", focus: "composer" },
    { source: "a Dashboard task in the sheet", layout: "sheet", focus: "card" },
  ] as const)("on $source gives focus to the $focus", async ({ layout, focus }) => {
    await using screen = await renderComposer(quoteOf("dashboard-task-t-1"), layout);

    await screen.openComment("send");
    await userEvent.keyboard("A, please{Control>}{Enter}{/Control}");
    await vi.waitFor(() => expect(document.activeElement).toBe(focusIn[focus]()));
    expect(screen.prompt()).toBe("");
    expect(screen.onCloseSheet).not.toHaveBeenCalled();
  });
});
