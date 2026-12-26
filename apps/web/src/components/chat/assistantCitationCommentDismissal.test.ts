import { ASSISTANT_CITATION_MAX_COMMENT_LENGTH } from "@t3tools/contracts/assistantCitations";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";
import { describe, expect, it } from "vite-plus/test";

import { formatInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { fileContextReference } from "~/lib/composerContextRecords";
import {
  assistantCitationRecordingOffset,
  findAssistantCitationOccurrence,
  readStoredAssistantCitationComment,
  resolveAssistantCitationCommentDismissal,
  writeStoredAssistantCitationComment,
} from "./assistantCitationCommentDismissal";
import { composerContextRecordsFromDraft } from "../composerContextPresentation";
import { createComposerFileAttachment } from "./composerAttachmentFiles";

describe("resolveAssistantCitationCommentDismissal", () => {
  it("commits typed text when the popover is dismissed by clicking away", () => {
    expect(
      resolveAssistantCitationCommentDismissal({
        reason: "outside-press",
        draft: "needs a retry",
        savedComment: undefined,
      }),
    ).toEqual({ kind: "commit", comment: "needs a retry" });
  });
});

describe("stored citation comment persistence", () => {
  const citation = {
    version: 1 as const,
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
    messageId: MessageId.make("message"),
    text: "retry loop",
    start: 0,
    end: 10,
    prefix: "",
    suffix: "",
  };

  it("reads and writes a specific duplicate citation occurrence without disturbing siblings", () => {
    const first = serializeAssistantCitation(withAssistantCitationComment(citation, "first note"));
    const second = serializeAssistantCitation(citation);
    const prompt = `Before ${first} middle ${second} after`;
    const occurrence = findAssistantCitationOccurrence(
      prompt,
      `Before ${first} middle `.length,
      citation,
    );

    expect(occurrence).toMatchObject({ index: 1, count: 2 });
    expect(readStoredAssistantCitationComment(prompt, occurrence!)).toBe("");
    expect(writeStoredAssistantCitationComment(prompt, occurrence!, "second note")).toBe(
      `Before ${first} middle ${serializeAssistantCitation(withAssistantCitationComment(citation, "second note"))} after`,
    );
    expect(
      writeStoredAssistantCitationComment(
        prompt,
        occurrence!,
        "x".repeat(ASSISTANT_CITATION_MAX_COMMENT_LENGTH + 1),
      ),
    ).toBeNull();
  });

  it("does not retarget a surviving sibling after the dictated occurrence is removed", () => {
    const first = serializeAssistantCitation(citation);
    const second = serializeAssistantCitation(withAssistantCitationComment(citation, "keep"));
    const occurrence = findAssistantCitationOccurrence(`${first} ${second}`, 0, citation)!;
    expect(readStoredAssistantCitationComment(second, occurrence)).toBeNull();
    expect(writeStoredAssistantCitationComment(second, occurrence, "dictated")).toBeNull();
  });

  it("places a recording after its own citation's recordings and before anything else", () => {
    const attach = (name: string, type: string) =>
      createComposerFileAttachment(new File([new Uint8Array(32_044)], name, { type }));
    const files = [
      attach("recording-1700000000000.wav", "audio/wav"),
      attach("recording-1700000000001.wav", "audio/wav"),
      attach("notes.txt", "text/plain"),
    ];
    const [first, second, notes] = files.map((file) =>
      formatInlineContextReference(fileContextReference(file)),
    );
    const cite = serializeAssistantCitation(citation);
    const occurrence = findAssistantCitationOccurrence(cite, 0, citation)!;
    const records = composerContextRecordsFromDraft({ terminalContexts: [], files });
    const placed = (prompt: string) => {
      const offset = assistantCitationRecordingOffset(prompt, occurrence, records);
      return offset === null ? null : prompt.slice(0, offset);
    };

    expect(placed(`${cite} ${first} ${second} ${notes} `)).toBe(`${cite} ${first} ${second}`);
    expect(placed(`${cite} ${notes} ${first} `)).toBe(cite);
    expect(placed(`${first} ${cite} then ${second} `)).toBe(`${first} ${cite}`);
    expect(placed(`**${cite}** ${first} ${second} ${notes} `)).toBe(
      `**${cite}** ${first} ${second}`,
    );
    expect(placed(`**${cite}** ${notes} ${first} `)).toBe(`**${cite}**`);
    expect(placed(`~~***${cite}***~~ ${first} `)).toBe(`~~***${cite}***~~ ${first}`);
    expect(placed(`\`${cite}\` ${first} `)).toBe(`\`${cite}\` ${first}`);
    expect(placed(`**${cite} ${first}** ${second} `)).toBe(`**${cite} ${first}** ${second}`);
    expect(placed(`${cite}**bold** ${first} `)).toBe(cite);
    expect(placed(`${cite} * ${first} `)).toBe(cite);
    expect(placed(`${first} `)).toBeNull();
  });
});
