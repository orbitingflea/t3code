import { describe, expect, it } from "@effect/vitest";

import { createFileTreeDragMentionController } from "~/components/files/fileTreeDragMention";

const makeTransfer = (plainText = "") => {
  const data = new Map<string, string>([["text/plain", plainText]]);
  return {
    setData: (format: string, value: string) => void data.set(format, value),
  };
};

const rowNode = (path: string) => ({
  getAttribute: (name: string) => (name === "data-item-path" ? path : null),
});

describe("file tree drag row identity for right-panel drop", () => {
  it("returns the dragged row path for single-row and multi-selection drags and null otherwise", () => {
    const controller = createFileTreeDragMentionController({});
    expect(
      controller.handleDragStart({
        dataTransfer: makeTransfer(),
        composedPath: () => [{}, rowNode("docs/index.md"), {}],
      }),
    ).toBe("docs/index.md");

    expect(
      controller.handleDragStart({
        dataTransfer: makeTransfer("selected text"),
        composedPath: () => [{}],
      }),
    ).toBeNull();

    controller.handleSelectionChange(["docs/index.md", "docs/api.md", "src/app.ts"]);
    expect(
      controller.handleDragStart({
        dataTransfer: makeTransfer(),
        composedPath: () => [rowNode("docs/api.md")],
      }),
    ).toBe("docs/api.md");
  });
});
