import type { ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import {
  ComposerContextId,
  type OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import { describe, expect, it } from "vite-plus/test";

import {
  trimVoiceTextSegment,
  voiceMessageCopyText,
  voiceMessageDisplayText,
} from "./chatVoiceTranscription.ts";

function voiceAttachment(id: string, name = "Voice.wav"): ChatFileAttachment {
  return {
    type: "file",
    id,
    name,
    mimeType: "audio/wav",
    sizeBytes: 32_044,
  };
}

function voiceContext(
  entries: ReadonlyArray<{ readonly contextId: string; readonly attachment: ChatFileAttachment }>,
): OrchestrationMessageContext {
  return {
    version: 1,
    records: entries.map(({ contextId, attachment }) => ({
      version: 1,
      kind: "file",
      contextId: ComposerContextId.make(contextId),
      label: "Voice",
      attachmentId: attachment.id,
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
    })),
  };
}

describe("voiceMessageCopyText", () => {
  it("keeps pending and failed recording references while substituting completed transcripts", () => {
    const first = voiceAttachment("att-1", "Voice.wav");
    const second = voiceAttachment("att-2", "Voice 2.wav");
    const context = voiceContext([
      { contextId: "file_v1", attachment: first },
      { contextId: "file_v2", attachment: second },
    ]);
    const text =
      "Check [Voice](t3-context://v1/file/file_v1) and [Voice](t3-context://v1/file/file_v2)";

    expect(
      voiceMessageCopyText({
        text,
        attachments: [first, second],
        context,
        voiceTranscripts: {
          "att-1": { status: "pending", updatedAt: "2026-12-25T00:00:00.000Z" },
          "att-2": { status: "failed", error: "network", updatedAt: "2026-12-25T00:00:00.000Z" },
        },
      }),
    ).toBe(text);

    expect(
      voiceMessageCopyText({
        text,
        attachments: [first, second],
        context,
        voiceTranscripts: {
          "att-1": {
            status: "completed",
            transcript: "the first note",
            updatedAt: "2026-12-25T00:00:01.000Z",
          },
          "att-2": { status: "pending", updatedAt: "2026-12-25T00:00:00.000Z" },
        },
      }),
    ).toBe("Check the first note and [Voice](t3-context://v1/file/file_v2)");

    expect(
      voiceMessageCopyText({
        text,
        attachments: [first, second],
        context,
        voiceTranscripts: {
          "att-1": {
            status: "completed",
            transcript: "the first note",
            updatedAt: "2026-12-25T00:00:01.000Z",
          },
          "att-2": {
            status: "completed",
            transcript: "the second note",
            updatedAt: "2026-12-25T00:00:02.000Z",
          },
        },
      }),
    ).toBe("Check the first note and the second note");

    expect(
      voiceMessageDisplayText({
        text,
        attachments: [first, second],
        context,
        voiceTranscripts: {
          "att-1": {
            status: "completed",
            transcript: "the first note",
            updatedAt: "2026-12-25T00:00:01.000Z",
          },
          "att-2": { status: "pending", updatedAt: "2026-12-25T00:00:00.000Z" },
        },
      }),
    ).toBe("Check the first note and ");
  });

  it("returns the original text unchanged when voiceTranscripts is absent", () => {
    const clip = voiceAttachment("att-1");
    const context = voiceContext([{ contextId: "file_v1", attachment: clip }]);
    const text = "Check [Voice](t3-context://v1/file/file_v1)";

    expect(
      voiceMessageCopyText({
        text,
        attachments: [clip],
        context,
        voiceTranscripts: undefined,
      }),
    ).toBe(text);
  });
});

describe("trimVoiceTextSegment", () => {
  it("preserves leading code indentation while dropping surrounding blank lines", () => {
    expect(trimVoiceTextSegment({ start: 0, text: "    const a = 1;\n\n" })).toBe(
      "    const a = 1;",
    );
    expect(trimVoiceTextSegment({ start: 0, text: "\tconst a = 1;\n" })).toBe("\tconst a = 1;");
    expect(trimVoiceTextSegment({ start: 35, text: "\n\n    const b = 2;\n    return b;\n" })).toBe(
      "    const b = 2;\n    return b;",
    );
    expect(trimVoiceTextSegment({ start: 35, text: " \r\n\r\n    const c = 3;\r\n" })).toBe(
      "    const c = 3;",
    );
  });

  it("strips inline whitespace after a recording and drops blank-only segments", () => {
    expect(trimVoiceTextSegment({ start: 35, text: " follow-up note" })).toBe("follow-up note");
    expect(trimVoiceTextSegment({ start: 35, text: "\tfollow-up note" })).toBe("follow-up note");
    expect(trimVoiceTextSegment({ start: 35, text: "     follow-up note" })).toBe("follow-up note");
    expect(trimVoiceTextSegment({ start: 35, text: " follow-up note\n\n    const d = 4;" })).toBe(
      "follow-up note\n\n    const d = 4;",
    );
    expect(trimVoiceTextSegment({ start: 0, text: "before recording " })).toBe("before recording");
    expect(trimVoiceTextSegment({ start: 35, text: "  \r\n\t \n  " })).toBe("");
  });

  it("dedents nested list items and list continuation text after a recording", () => {
    expect(trimVoiceTextSegment({ start: 22, text: "\n    - next point" })).toBe("- next point");
    expect(trimVoiceTextSegment({ start: 22, text: "\n\t- next point" })).toBe("- next point");
    expect(
      trimVoiceTextSegment({
        start: 22,
        text: "\n    - next point\n    - third point\n        - child",
      }),
    ).toBe("- next point\n- third point\n    - child");
    expect(
      trimVoiceTextSegment({ start: 22, text: "\n\n    - next point\n\n    - third point" }),
    ).toBe("- next point\n\n- third point");
    expect(trimVoiceTextSegment({ start: 22, text: "\n\n    2. second step" })).toBe(
      "2. second step",
    );
    expect(
      trimVoiceTextSegment({ start: 20, text: "\n    continuation text\n\n    second paragraph" }),
    ).toBe("continuation text\n\nsecond paragraph");
    expect(
      trimVoiceTextSegment({
        start: 22,
        text: "\n    - next point\n\nHere is code:\n\n    const x = 1;",
      }),
    ).toBe("- next point\n\nHere is code:\n\n    const x = 1;");
  });
});
