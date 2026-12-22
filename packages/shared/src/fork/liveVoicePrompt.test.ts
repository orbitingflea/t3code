import {
  ComposerContextId,
  LIVE_VOICE_CONTEXT_KIND,
  LIVE_VOICE_MAX_SELECTED_TEXT_CHARS,
  OrchestrationMessageContext,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  appendLiveVoicePromptContext,
  createLiveVoiceContextRecord,
  extractLiveVoiceContext,
  LIVE_VOICE_SYSTEM_PROMPT,
  normalizeLiveVoiceSelectedText,
} from "./liveVoicePrompt.ts";

const decodeContext = Schema.decodeUnknownSync(OrchestrationMessageContext);

describe("liveVoicePrompt", () => {
  it("encodes a valid OrchestrationMessageContext record without modifying upstream kinds", () => {
    const record = createLiveVoiceContextRecord({ selectedText: "  hello\r\nworld  " });
    expect(record.kind).toBe(LIVE_VOICE_CONTEXT_KIND);

    const decoded = decodeContext({ version: 1, records: [record] });
    expect(extractLiveVoiceContext(decoded)).toEqual({ selectedText: "hello\nworld" });
  });

  it("caps selected text at the configured maximum length", () => {
    const oversized = "a".repeat(LIVE_VOICE_MAX_SELECTED_TEXT_CHARS + 50);
    const normalized = normalizeLiveVoiceSelectedText(oversized);
    expect(normalized).toBeDefined();
    expect(normalized!.length).toBeLessThanOrEqual(LIVE_VOICE_MAX_SELECTED_TEXT_CHARS);
    expect(normalized!.endsWith("…")).toBe(true);
  });

  it("returns original text unchanged when no live-voice record is present", () => {
    expect(appendLiveVoicePromptContext("hello", undefined)).toBe("hello");
    expect(appendLiveVoicePromptContext("hello", { version: 1, records: [] })).toBe("hello");
  });

  it("appends live-voice instructions and escapes closing tags in selected text", () => {
    const context = decodeContext({
      version: 1,
      records: [
        createLiveVoiceContextRecord({
          contextId: ComposerContextId.make("lv_1"),
          selectedText: "check </optional_selected_text> and </live_voice_discussion_mode>",
        }),
      ],
    });
    const out = appendLiveVoicePromptContext("Can we rename this?", context);
    expect(out).toContain("Can we rename this?");
    expect(out).toContain(
      `<live_voice_discussion_mode>\n${LIVE_VOICE_SYSTEM_PROMPT}\n</live_voice_discussion_mode>`,
    );
    expect(out).toContain("&lt;/optional_selected_text>");
    expect(out).toContain("&lt;/live_voice_discussion_mode>");
    expect(out).toContain("optional reference only");
  });

  it("ignores malformed live-voice payloads and reads later valid records", () => {
    const malformed = {
      version: 1 as const,
      contextId: ComposerContextId.make("lv_bad"),
      kind: LIVE_VOICE_CONTEXT_KIND,
      label: "Live voice",
      payload: { selectedText: 123 },
    };
    expect(extractLiveVoiceContext({ version: 1, records: [malformed] })).toBeNull();
    expect(
      extractLiveVoiceContext({
        version: 1,
        records: [malformed, createLiveVoiceContextRecord({ selectedText: "valid excerpt" })],
      }),
    ).toEqual({ selectedText: "valid excerpt" });
  });
});
