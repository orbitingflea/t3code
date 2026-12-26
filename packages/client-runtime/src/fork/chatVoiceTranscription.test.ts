import type { ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import {
  ComposerContextId,
  type OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import { describe, expect, it } from "vite-plus/test";

import { voiceMessageCopyText, voiceMessageDisplayText } from "./chatVoiceTranscription.ts";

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
