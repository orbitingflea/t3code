import {
  ChatAttachmentId,
  ComposerContextId,
  MessageId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  VOICE_TRANSCRIPTION_FAILED_MARKER,
  VOICE_TRANSCRIPTION_PENDING_MARKER,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { deriveTimelineEntriesFromVisibleTurnItems } from "../../session-logic";

import {
  buildComposerPromptHistoryEntries,
  recallComposerMessage,
  recallableComposerPrompt,
  stepComposerPromptHistory,
  type ComposerPromptHistoryPosition,
} from "./composerPromptHistory";

const entries = buildComposerPromptHistoryEntries([
  { id: "m1", role: "user", text: "first" },
  { id: "a1", role: "assistant", text: "reply" },
  { id: "m2", role: "user", text: "second" },
  { id: "m3", role: "user", text: "third" },
]);

function backward(position: ComposerPromptHistoryPosition | null, currentPrompt: string) {
  return stepComposerPromptHistory({ direction: "backward", entries, position, currentPrompt });
}

function forward(position: ComposerPromptHistoryPosition | null, currentPrompt: string) {
  return stepComposerPromptHistory({ direction: "forward", entries, position, currentPrompt });
}

describe("recallableComposerPrompt", () => {
  it("removes canonical references without restoring dangling chips", () => {
    const sent =
      "Look at [Terminal](t3-context://v1/terminal/term-1) please\n    indented  code\n![image](t3-context://v1/image/img-1)";
    expect(recallableComposerPrompt(sent)).toBe("Look at please\n    indented  code");
    expect(recallableComposerPrompt("![image](t3-context://v1/image/img-1)")).toBe("");
  });

  it("keeps the first line's indentation", () => {
    const code = '    if ready:\n        print("go")';
    expect(recallableComposerPrompt(code)).toBe(code);
    expect(recallableComposerPrompt(`Ultrathink:\n${code}`)).toBe(code);
    expect(recallableComposerPrompt(`![image](t3-context://v1/image/img-1)\n${code}`)).toBe(code);
  });

  it("strips only real trailing review comments", () => {
    const review = (note: string) =>
      `<review_comment sectionId="s" filePath="f.ts" startIndex="1" endIndex="1">${note}</review_comment>`;
    const prose = "Handle <review_comment> tags:";
    expect(recallableComposerPrompt(`${prose}\n\n${review("note")}`)).toBe(prose);
    const fenced = review("\n```diff\n+</review_comment>\n```\n");
    expect(recallableComposerPrompt(`Fix\n${review("a")}\n${fenced}`)).toBe("Fix");
    const bigDiff = review(`\n\`\`\`diff\n${"x".repeat(32_001)}\n\`\`\`\n`);
    expect(recallableComposerPrompt(`Fix\n${bigDiff}`)).toBe("Fix");
    const example = "Use <review_comment>example</review_comment>";
    expect(recallableComposerPrompt(example)).toBe(example);
  });

  it("strips appended context blocks back to the text the user wrote", () => {
    const terminal = (line: number) =>
      `<terminal_context>\n- shell line ${line}:\n  okay\n</terminal_context>`;
    const kept = `Why does this fail?\n${terminal(1)}\nIs it the shell?`;
    expect(recallableComposerPrompt(`${kept}\n\n${terminal(4)}`)).toBe(kept);
    expect(
      recallableComposerPrompt(`Explain @shell:4 now\n\n${terminal(4)}\n\n${terminal(7)}`),
    ).toBe("Explain now");
    const inline = "Write <preview_annotation>\na\n</preview_annotation> or <preview_annotation>";
    expect(recallableComposerPrompt(`${inline}\nb\n</preview_annotation>`)).toBe(
      `${inline}\nb\n</preview_annotation>`,
    );
  });
});

describe("buildComposerPromptHistoryEntries", () => {
  it("skips messages sent by automations, agents, and T3 Code", () => {
    const typed = buildComposerPromptHistoryEntries([
      { id: "m1", role: "user", text: "typed" },
      { id: "m2", role: "user", text: "scheduled", scheduledTaskId: ScheduledTaskId.make("task") },
      {
        id: "scheduled-task-message:task:1:scheduled",
        role: "user",
        text: "[Triggered by schedule task: Daily]\n\nlegacy scheduled",
      },
      { id: "m3", role: "user", text: "from agent", createdBy: "agent", creationSource: "mcp" },
      { id: "m4", role: "user", text: "from server", createdBy: "agent", creationSource: "server" },
    ]);
    expect(typed.map((entry) => entry.id)).toEqual(["m1"]);
  });
});

describe("stepComposerPromptHistory", () => {
  it("walks back from the newest entry", () => {
    const first = backward(null, "");
    expect(first).toMatchObject({
      position: { entryId: "m3", recalled: "third" },
      prompt: "third",
    });
    expect(backward(first!.position, "third")?.prompt).toBe("second");
  });

  it("walks forward and empties the composer past the newest entry", () => {
    const newer = forward({ entryId: "m2", recalled: "second" }, "second");
    expect(newer?.prompt).toBe("third");
    expect(forward(newer!.position, "third")).toEqual({
      position: null,
      prompt: "",
      mentions: { threadContexts: [], environmentContexts: [] },
    });
  });

  it("treats an edited recall as a fresh draft", () => {
    const position: ComposerPromptHistoryPosition = { entryId: "m3", recalled: "third" };
    expect(backward(position, "third edited")).toBeNull();
    expect(forward(position, "third edited")).toBeNull();
    expect(backward(position, "")?.position).toEqual({ entryId: "m3", recalled: "third" });
  });

  it("restores pending and completed voice chips on rewind", () => {
    const attachmentId = ChatAttachmentId.make("att-voice-rewind");
    const oldContextId = ComposerContextId.make("ctx-old-voice");
    const newChip = "[Voice](t3-context://v1/file/ctx-new-voice)";
    const context = {
      version: 1 as const,
      records: [
        {
          version: 1 as const,
          kind: "file" as const,
          label: "Voice",
          contextId: oldContextId,
          attachmentId,
          name: "Voice.wav",
          mimeType: "audio/wav",
          sizeBytes: 32_044,
        },
      ],
    };
    const attachmentChips = new Map([[oldContextId, newChip]]);

    const pendingText = `Before ${VOICE_TRANSCRIPTION_PENDING_MARKER} after`;
    const pendingStart = "Before ".length;
    const pendingEnd = pendingStart + VOICE_TRANSCRIPTION_PENDING_MARKER.length;
    expect(
      recallComposerMessage(
        {
          text: pendingText,
          context,
          voiceTranscripts: [
            {
              attachmentId,
              fileName: "Voice.wav",
              status: "pending",
              start: pendingStart,
              end: pendingEnd,
              updatedAt: "2026-12-19T16:30:00.000Z",
            },
          ],
        },
        attachmentChips,
      ).prompt,
    ).toBe(`Before ${newChip} after`);

    const completedText = "Before spoken words after";
    expect(
      recallComposerMessage(
        {
          text: completedText,
          context,
          voiceTranscripts: [
            {
              attachmentId,
              fileName: "Voice.wav",
              status: "completed",
              start: "Before ".length,
              end: "Before spoken words".length,
              updatedAt: "2026-12-19T16:30:05.000Z",
            },
          ],
        },
        attachmentChips,
      ).prompt,
    ).toBe(`Before ${newChip} after`);

    const now = DateTime.makeUnsafe("2026-12-19T16:30:00.000Z");
    const threadId = ThreadId.make("thread-voice-rewind");
    const runId = RunId.make("run-voice-rewind");
    const makeRow = (
      id: string,
      ordinal: number,
      prefix: string,
      status: "pending" | "failed" | "completed",
      slotText: string,
    ) => ({
      position: ordinal,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: TurnItemId.make(`turn-item:${id}`),
      item: {
        id: TurnItemId.make(`turn-item:${id}`),
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed" as const,
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "user_message" as const,
        messageId: MessageId.make(id),
        inputIntent: "turn_start" as const,
        createdBy: "user" as const,
        creationSource: "web" as const,
        text: `${prefix}${slotText} after`,
        context,
        attachments: [
          {
            type: "file" as const,
            id: attachmentId,
            name: "Voice.wav",
            mimeType: "audio/wav",
            sizeBytes: 32_044,
          },
        ],
        voiceTranscripts: [
          {
            attachmentId,
            fileName: "Voice.wav",
            status,
            start: prefix.length,
            end: prefix.length + slotText.length,
            ...(status === "failed" ? { error: "timeout" } : {}),
            updatedAt: "2026-12-19T16:30:05.000Z",
          },
        ],
      },
    });
    const timelineMessages = deriveTimelineEntriesFromVisibleTurnItems({
      optimisticMessages: [],
      visibleTurnItems: [
        makeRow("msg-pending", 0, "First ", "pending", VOICE_TRANSCRIPTION_PENDING_MARKER),
        makeRow("msg-failed", 1, "Second ", "failed", VOICE_TRANSCRIPTION_FAILED_MARKER),
        makeRow("msg-done", 2, "Third ", "completed", "spoken words"),
      ],
    }).flatMap((entry) => (entry.kind === "message" ? [entry.message] : []));

    expect(timelineMessages).toHaveLength(3);
    expect(
      timelineMessages.map((message) => recallComposerMessage(message, attachmentChips).prompt),
    ).toEqual([`First ${newChip} after`, `Second ${newChip} after`, `Third ${newChip} after`]);
    expect(
      buildComposerPromptHistoryEntries(timelineMessages).map((entry) => entry.prompt),
    ).toEqual(["First after", "Second after", "Third after"]);
  });
});
