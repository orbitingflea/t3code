import "~/index.css";

import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { claimPanelLinkDrop, type PanelLink, startPanelLinkDrag } from "./panelLinkDrag";

const ref = scopeThreadRef(EnvironmentId.make("environment-local"), ThreadId.make("thread-drag"));

function selectSubstring(root: Node, substring: string): Range {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const start = (node.textContent ?? "").indexOf(substring);
    if (start === -1) continue;
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, start + substring.length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    return range;
  }
  throw new Error(`Substring "${substring}" not found`);
}

describe("startPanelLinkDrag", () => {
  it("ignores a text selection dragged from inside a link, while keeping normal link drags", async () => {
    const open = vi.fn(() => "browser:1");
    let claimed: PanelLink | null = null;
    let sawDrop = false;

    await using _screen = await render(
      <div className="flex flex-col gap-6 p-6">
        <p data-testid="other">unrelated paragraph text</p>
        <a
          href="https://example.com/docs"
          className="inline-block select-text p-2 text-base"
          onDragStart={(event) => startPanelLinkDrag(event, { panelRef: ref, open })}
        >
          read the docs carefully
        </a>
        <a
          href="https://example.com/code"
          className="inline-block select-text p-2 text-base"
          onDragStart={(event) => startPanelLinkDrag(event, { panelRef: ref, open })}
        >
          <code>inline code link</code>
        </a>
        <div
          data-testid="dropzone"
          className="h-32 w-64 border"
          onDragOver={(event) => event.preventDefault()}
          onDrop={(event) => {
            event.preventDefault();
            sawDrop = true;
            claimed = claimPanelLinkDrop(ref, event.dataTransfer);
          }}
        >
          Drop here
        </div>
      </div>,
      { router: false },
    );

    const link = page.getByRole("link", { name: "read the docs carefully" });
    const dropzone = page.getByTestId("dropzone");
    const linkEl = link.element();

    // 1. Select text inside the link and drag that selection to the dropzone.
    const range = selectSubstring(linkEl, "the docs");
    const linkRect = linkEl.getBoundingClientRect();
    const rangeRect = range.getBoundingClientRect();
    await userEvent.dragAndDrop(link, dropzone, {
      sourcePosition: {
        x: Math.round(rangeRect.left - linkRect.left + rangeRect.width / 2),
        y: Math.round(rangeRect.top - linkRect.top + rangeRect.height / 2),
      },
      steps: 10,
    });
    expect(sawDrop).toBe(true);
    expect(claimed).toBeNull();

    // 1b. Select text inside a nested inline element in a link and drag that selection.
    sawDrop = false;
    claimed = null;
    const codeLink = page.getByRole("link", { name: "inline code link" });
    const codeLinkEl = codeLink.element();
    const codeRange = selectSubstring(codeLinkEl, "code");
    const codeLinkRect = codeLinkEl.getBoundingClientRect();
    const codeRangeRect = codeRange.getBoundingClientRect();
    await userEvent.dragAndDrop(codeLink, dropzone, {
      sourcePosition: {
        x: Math.round(codeRangeRect.left - codeLinkRect.left + codeRangeRect.width / 2),
        y: Math.round(codeRangeRect.top - codeLinkRect.top + codeRangeRect.height / 2),
      },
      steps: 10,
    });
    expect(sawDrop).toBe(true);
    expect(claimed).toBeNull();

    // 2. Selecting text elsewhere still lets dragging the link itself carry the panel link.
    sawDrop = false;
    claimed = null;
    selectSubstring(page.getByTestId("other").element(), "unrelated");
    await userEvent.dragAndDrop(link, dropzone, { steps: 10 });
    expect(sawDrop).toBe(true);
    expect(claimed).not.toBeNull();
  });
});
