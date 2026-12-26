import { expect, it } from "@effect/vitest";
import {
  formatInlineContextReference,
  removeInlineContextReference,
} from "../composerEditor/inlineContextReferences.ts";
import { restoreInlineContextReference } from "./removedRecording.ts";

it("restores a trailing recording before text added on a new line", () => {
  const contextId = "file_a";
  const recording = formatInlineContextReference({ kind: "file", contextId, label: "A" });
  const before = `Intro ${recording} `;
  const { prompt } = removeInlineContextReference(before, contextId);

  expect(restoreInlineContextReference(`${prompt}\nmore`, before, contextId)).toBe(
    `${before}\nmore`,
  );
});
