import { describe, expect, it } from "vite-plus/test";

import { turnItemReplyText } from "./turnItemReplyText.ts";

describe("turnItemReplyText", () => {
  it("returns assistant_message text and skips streaming messages in heard mode", () => {
    expect(turnItemReplyText({ type: "assistant_message", text: "Done.", streaming: false })).toBe(
      "Done.",
    );
    expect(
      turnItemReplyText(
        { type: "assistant_message", text: "Done.", streaming: false },
        { mode: "displayed" },
      ),
    ).toBe("Done.");
    expect(
      turnItemReplyText({ type: "assistant_message", text: "Working...", streaming: true }),
    ).toBeUndefined();
    expect(
      turnItemReplyText(
        { type: "assistant_message", text: "Working...", streaming: true },
        { mode: "displayed" },
      ),
    ).toBe("Working...");
    expect(turnItemReplyText({ type: "assistant_message", text: "", streaming: false })).toBe("");
  });

  it("extracts completed spoken replies from voice_speak, voice_release_draft, and Code Mode execute", () => {
    const text = "Build succeeded. All checks are green.";
    const spokenMessage = {
      status: "completed" as const,
      text,
      heardCount: 2,
      totalSentences: 2,
      cutoffCharIndex: text.length,
    };

    for (const item of [
      {
        type: "dynamic_tool" as const,
        status: "completed" as const,
        toolName: "mcp__t3-code__voice_speak",
        output: { spokenMessage },
      },
      {
        type: "dynamic_tool" as const,
        status: "completed" as const,
        toolName: "t3-code.voice_speak",
        output: JSON.stringify({ spokenMessage, message: "Spoken." }),
      },
      {
        type: "dynamic_tool" as const,
        status: "completed" as const,
        toolName: "t3-code.voice_release_draft",
        output: { spokenMessage },
      },
      {
        type: "dynamic_tool" as const,
        status: "completed" as const,
        toolName: "execute",
        output: JSON.stringify({ spokenMessage }),
      },
    ]) {
      expect(turnItemReplyText(item)).toBe(text);
      expect(turnItemReplyText(item, { mode: "displayed" })).toBe(text);
    }
  });

  it("handles interrupted spoken replies according to mode", () => {
    const text = "First sentence. Second sentence.";
    const partial = {
      type: "dynamic_tool" as const,
      status: "completed" as const,
      toolName: "mcp__t3-code__voice_speak",
      output: {
        spokenMessage: {
          status: "interrupted" as const,
          text,
          heardCount: 1,
          totalSentences: 2,
          cutoffCharIndex: "First sentence.".length,
          interruptReason: "barge_in" as const,
        },
      },
    };

    expect(turnItemReplyText(partial)).toBe("First sentence.");
    expect(turnItemReplyText(partial, { mode: "displayed" })).toBe(
      "First sentence. [Stopped here] Second sentence.",
    );

    const unheard = {
      type: "dynamic_tool" as const,
      status: "completed" as const,
      toolName: "mcp__t3-code__voice_speak",
      output: {
        spokenMessage: {
          status: "interrupted" as const,
          text,
          heardCount: 0,
          totalSentences: 2,
          cutoffCharIndex: 0,
          interruptReason: "barge_in" as const,
        },
      },
    };

    expect(turnItemReplyText(unheard)).toBeUndefined();
    expect(turnItemReplyText(unheard, { mode: "displayed" })).toBe(`[Stopped here]\n\n${text}`);
  });

  it("handles running voice_speak only in displayed mode and ignores non-speaking running tools", () => {
    const speaking = {
      type: "dynamic_tool" as const,
      status: "running" as const,
      toolName: "mcp__t3-code__voice_speak",
      input: { text: "Checking the logs now." },
    };

    expect(turnItemReplyText(speaking)).toBeUndefined();
    expect(turnItemReplyText(speaking, { mode: "displayed" })).toBe("Checking the logs now.");

    const runningExecute = {
      type: "dynamic_tool" as const,
      status: "running" as const,
      toolName: "execute",
      input: { code: "await voice_speak()", text: "Should not match" },
    };
    expect(turnItemReplyText(runningExecute)).toBeUndefined();
    expect(turnItemReplyText(runningExecute, { mode: "displayed" })).toBeUndefined();
  });

  it("ignores failed, cancelled, errored, and non-reply items", () => {
    const spokenMessage = {
      status: "completed" as const,
      text: "Blocked.",
      heardCount: 1,
      totalSentences: 1,
      cutoffCharIndex: "Blocked.".length,
    };

    for (const item of [
      {
        type: "dynamic_tool" as const,
        status: "failed" as const,
        toolName: "mcp__t3-code__voice_speak",
        output: { spokenMessage },
      },
      {
        type: "dynamic_tool" as const,
        status: "cancelled" as const,
        toolName: "mcp__t3-code__voice_speak",
        output: { spokenMessage },
      },
      {
        type: "dynamic_tool" as const,
        status: "completed" as const,
        toolName: "mcp__t3-code__voice_speak",
        output: { isError: true, spokenMessage },
      },
      {
        type: "dynamic_tool" as const,
        status: "completed" as const,
        toolName: "mcp__t3-code__send_to_user",
        output: { sentMessage: "Sent text" },
      },
      {
        type: "dynamic_tool" as const,
        status: "completed" as const,
        toolName: "bash",
        output: "ok",
      },
      { type: "user_message" as const },
      { type: "proposed_plan" as const },
      { type: "command_execution" as const },
    ]) {
      expect(turnItemReplyText(item)).toBeUndefined();
      expect(turnItemReplyText(item, { mode: "displayed" })).toBeUndefined();
    }
  });
});
