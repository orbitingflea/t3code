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

it("does not insert inside a newly added attachment link or replaced word", () => {
  const before = `[a ${recording} `;
  const attachment = formatInlineContextReference({
    kind: "file",
    contextId: "file_abc",
    label: "abc.txt",
  });
  expect(restoreInlineContextReference(`${attachment} `, before, contextId)).toBe(
    `${attachment} ${recording} `,
  );

  const spacedAttachment = formatInlineContextReference({
    kind: "file",
    contextId: "file_ab",
    label: "a b.txt",
  });
  expect(restoreInlineContextReference(`${spacedAttachment} `, before, contextId)).toBe(
    `${spacedAttachment} ${recording} `,
  );

  expect(restoreInlineContextReference("Introduction", `Intro ${recording} `, contextId)).toBe(
    `Introduction ${recording} `,
  );
});
