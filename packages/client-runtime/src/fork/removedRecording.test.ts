import { expect, it } from "@effect/vitest";
import {
  formatInlineContextReference,
  removeInlineContextReference,
} from "../composerEditor/inlineContextReferences.ts";
import { restoreInlineContextReference } from "./removedRecording.ts";

const contextId = "file_a";
const recording = formatInlineContextReference({ kind: "file", contextId, label: "A" });

it("restores a trailing recording before text added on a new line", () => {
  const before = `Intro ${recording} `;
  const { prompt } = removeInlineContextReference(before, contextId);

  expect(restoreInlineContextReference(`${prompt}\nmore`, before, contextId)).toBe(
    `${before}\nmore`,
  );
});

it("keeps the recording on its own line when the editor deletes only the reference", () => {
  const before = `Intro\n${recording} `;
  const prompt = before.replace(recording, "");

  expect(restoreInlineContextReference(prompt, before, contextId)).toBe(before);
});
