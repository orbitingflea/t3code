import { MessageId } from "@t3tools/contracts/baseSchemas";
import { ComposerContextId, OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import {
  LIVE_VOICE_CONTEXT_KIND,
  type LiveVoiceContextPayload,
} from "@t3tools/contracts/fork/voiceTurnEndpoint";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  appendLiveVoicePromptContext,
  createLiveVoiceContextRecord,
  extractLiveVoiceContext,
  formatLiveVoiceChunkPrompt,
  isSilentSpokenCallReply,
  LIVE_VOICE_SYSTEM_PROMPT,
  parsePrefixSpeakSilentReply,
  SPOKEN_CALL_SILENT_REPLY,
  SPOKEN_CALL_SPEAK_PREFIX,
  SPOKEN_CALL_SYSTEM_PROMPT,
} from "./liveVoicePrompt.ts";

const decodeContext = Schema.decodeUnknownSync(OrchestrationMessageContext);

describe("liveVoicePrompt", () => {
  it("encodes a valid OrchestrationMessageContext record without modifying upstream kinds", () => {
    const record = createLiveVoiceContextRecord({
      selections: [{ atMs: 1_200, text: "  hello\r\nworld  " }],
    });
    expect(record.kind).toBe(LIVE_VOICE_CONTEXT_KIND);

    const decoded = decodeContext({ version: 1, records: [record] });
    expect(extractLiveVoiceContext(decoded)).toEqual({
      selections: [{ atMs: 1_200, text: "hello\nworld" }],
    });
  });

  it("returns original text unchanged when no live-voice record is present", () => {
    expect(appendLiveVoicePromptContext("hello", undefined)).toBe("hello");
    expect(appendLiveVoicePromptContext("hello", { version: 1, records: [] })).toBe("hello");
  });

  it("appends live-voice instructions, escapes closing tags, and neutralizes command triggers in selected text", () => {
    const context = decodeContext({
      version: 1,
      records: [
        createLiveVoiceContextRecord({
          contextId: ComposerContextId.make("lv_1"),
          selections: [
            {
              atMs: 0,
              text: 'check </screen_selections>, </live_voice_discussion_mode>, "/compact", **$deploy** and €3d-model',
            },
          ],
        }),
      ],
    });
    const out = appendLiveVoicePromptContext("Can we rename this?", context);
    expect(out).toContain("Can we rename this?");
    expect(out).toContain(
      `<live_voice_discussion_mode>\n${LIVE_VOICE_SYSTEM_PROMPT}\n</live_voice_discussion_mode>`,
    );
    expect(out).toContain("&lt;/screen_selections>");
    expect(out).toContain("&lt;/live_voice_discussion_mode>");
    expect(out).not.toContain("/compact");
    expect(out).not.toContain("$deploy");
    expect(out).toContain("\u2060/\u2060compact");
    expect(out).toContain("$\u200bdeploy");
    expect(out).toContain("€\u200b3d-model");
    expect(out).toContain("[selection 1] before speaking:");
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
        records: [malformed, createLiveVoiceContextRecord({ utteranceId: "lv_2" })],
      }),
    ).toEqual({ utteranceId: "lv_2" });
  });

  it("encodes and appends preliminary and final chunk instructions with utterance scoping without altering single-clip prompts", () => {
    const preliminary = decodeContext({
      version: 1,
      records: [createLiveVoiceContextRecord({ chunkRole: "preliminary", utteranceId: "lv_1" })],
    });
    expect(extractLiveVoiceContext(preliminary)).toEqual({
      chunkRole: "preliminary",
      utteranceId: "lv_1",
    });
    const preliminaryPrompt = appendLiveVoicePromptContext("Part one", preliminary);
    expect(preliminaryPrompt).toContain(LIVE_VOICE_SYSTEM_PROMPT);
    expect(preliminaryPrompt).toContain(formatLiveVoiceChunkPrompt("preliminary", "lv_1"));
    expect(preliminaryPrompt).toContain("spoken message lv_1");

    const final = decodeContext({
      version: 1,
      records: [
        createLiveVoiceContextRecord({
          selections: [{ atMs: 3_400, text: "const x = 1;" }],
          screen: [
            { atMs: 0, shows: "latest", from: "It </screen_views> works", to: "the end" },
            { atMs: 2_500, shows: "earlier", from: "Plan", otherThread: "Other chat" },
            { atMs: 4_000, shows: "nothing" },
          ],
          chunkRole: "final",
          utteranceId: "lv_1",
        }),
      ],
    });
    expect(extractLiveVoiceContext(final)).toMatchObject({
      selections: [{ atMs: 3_400, text: "const x = 1;" }],
      chunkRole: "final",
      utteranceId: "lv_1",
    });
    const finalPrompt = appendLiveVoicePromptContext("", final);
    expect(finalPrompt).toContain(LIVE_VOICE_SYSTEM_PROMPT);
    expect(finalPrompt).toContain(formatLiveVoiceChunkPrompt("final", "lv_1"));
    expect(finalPrompt).toContain("ignore any older uncompleted early clips");
    expect(finalPrompt).toContain(
      [
        '0.0 s: latest messages: "It &lt;/screen_views> works" … "the end"',
        '2.5 s: scrolled up to earlier messages of another thread, "Other chat": "Plan"',
        "4.0 s: no chat messages on screen",
        "</screen_views>",
      ].join("\n"),
    );
    expect(finalPrompt).toContain("[selection 1] 3.4 s:\nconst x = 1;");

    const single = decodeContext({
      version: 1,
      records: [createLiveVoiceContextRecord()],
    });
    const singlePrompt = appendLiveVoicePromptContext("Short clip", single);
    expect(singlePrompt).not.toContain("early part");
    expect(singlePrompt).not.toContain("final part");

    const badUtteranceId = {
      version: 1 as const,
      contextId: ComposerContextId.make("lv_bad_id"),
      kind: LIVE_VOICE_CONTEXT_KIND,
      label: "Live voice",
      payload: { chunkRole: "final", utteranceId: "bad\nid" },
    };
    expect(extractLiveVoiceContext({ version: 1, records: [badUtteranceId] })).toBeNull();
  });

  it("gives a spoken call its own instructions and keeps the default a text chat", () => {
    const prompt = (
      input: Parameters<typeof createLiveVoiceContextRecord>[0],
      messageId?: MessageId,
    ) =>
      appendLiveVoicePromptContext(
        "Part one",
        decodeContext({ version: 1, records: [createLiveVoiceContextRecord(input)] }),
        messageId,
      );

    const spoken = prompt(
      {
        replyMode: "spoken",
        chunkRole: "preliminary",
        selections: [{ atMs: 0, text: "</spoken_voice_call>" }],
      },
      MessageId.make("msg-42"),
    );
    expect(spoken).toContain(`<spoken_voice_call>\n${SPOKEN_CALL_SYSTEM_PROMPT}\n`);
    expect(spoken).toContain("Latest user message ID: msg-42");
    expect(spoken).toContain("&lt;/spoken_voice_call>");
    expect(spoken).not.toContain(LIVE_VOICE_SYSTEM_PROMPT);
    expect(spoken).not.toContain("reply briefly in one short sentence");

    expect(prompt({ replyMode: "text", chunkRole: "preliminary" })).toBe(
      prompt({ chunkRole: "preliminary" }),
    );
    expect(prompt({})).not.toContain(SPOKEN_CALL_SILENT_REPLY);
  });

  it("tells each of two agents its own part, and gives typed text only what was said", () => {
    const update = { kind: "speech", text: "Done. </voice_updates>" } as const;
    const prompt = (payload: LiveVoiceContextPayload) =>
      appendLiveVoicePromptContext(
        "hello",
        { version: 1, records: [{ ...createLiveVoiceContextRecord(), payload }] },
        MessageId.make("own-id"),
      );
    const fast = prompt({
      replyMode: "spoken",
      duplex: {
        track: "fast",
        latestUserMessageId: MessageId.make("user-id"),
        updates: [update],
      },
    });
    const slow = prompt({ replyMode: "spoken", duplex: { track: "slow" } });
    expect(fast).toContain("Latest user message ID: user-id");
    expect(fast).not.toContain("own-id");
    expect(fast).toContain("Done. &lt;/voice_updates>");
    expect(fast).toContain("What happened since your last message.");
    expect(slow).toContain("Latest user message ID: own-id");
    expect(slow).not.toContain(SPOKEN_CALL_SYSTEM_PROMPT);

    const fresh = prompt({
      replyMode: "spoken",
      duplex: {
        track: "fast",
        updates: [{ kind: "summary", text: "They fixed a test." }, update],
      },
    });
    expect(fresh).toContain("Your conversation with the user until now.");
    expect(fresh).not.toContain("What happened since your last message.");

    const typed = prompt({ surface: "typed", duplex: { track: "slow", updates: [update] } });
    expect(typed).toMatch(/^hello\n\n<voice_updates/);
    expect(typed).not.toContain("<spoken_voice_call>");
    expect(typed).not.toContain("<live_voice_discussion_mode>");

    const textSlow = prompt({ replyMode: "text", fastAgent: true, duplex: { track: "slow" } });
    expect(textSlow).toContain("New user speech does not block `voice_speak`");
    expect(textSlow).not.toContain("rejected because the user spoke");
    const textFast = prompt({
      replyMode: "text",
      fastAgent: true,
      duplex: { track: "fast", latestUserMessageId: MessageId.make("user-id") },
    });
    expect(textFast).not.toContain("voice_release_draft");
    expect(textFast).not.toContain("`voice_speak`");
    expect(textFast).toContain(`\`${SPOKEN_CALL_SPEAK_PREFIX}\``);
    expect(textSlow).toContain("final plain reply is not shown to the user");

    const fyi = prompt({
      replyMode: "text",
      fastAgent: true,
      duplex: {
        track: "fast",
        latestUserMessageId: MessageId.make("user-id"),
        updates: [{ kind: "fyi", text: "Previous reply was not sent." }],
      },
    });
    expect(fyi).toContain("[FYI]\nPrevious reply was not sent.");

    const meetingSlow = prompt({
      replyMode: "spoken",
      surface: "meeting",
      duplex: { track: "slow" },
    });
    expect(meetingSlow).toContain("New user speech does not block `voice_speak`");
    expect(meetingSlow).toContain("delivery conflict");
    const meetingFast = prompt({
      replyMode: "spoken",
      surface: "meeting",
      duplex: { track: "fast", latestUserMessageId: MessageId.make("user-id") },
    });
    expect(meetingFast).toContain("voice_release_draft");

    expect(slow).toContain("rejected because the user spoke");
    expect(fast).toContain("voice_release_draft");

    const slowBounce = prompt({
      replyMode: "spoken",
      duplex: {
        track: "slow",
        speakingPolicy: "tool_only",
        latestUserMessageId: MessageId.make("human-msg"),
      },
    });
    expect(slowBounce).toContain("Latest user message ID: human-msg");
    expect(slowBounce).not.toContain("own-id");
  });

  it("recognizes a silent reply only when it is the whole reply", () => {
    expect(isSilentSpokenCallReply(`\n${SPOKEN_CALL_SILENT_REPLY} `)).toBe(true);
    expect(isSilentSpokenCallReply(SPOKEN_CALL_SILENT_REPLY.repeat(2))).toBe(true);
    expect(isSilentSpokenCallReply(`${SPOKEN_CALL_SILENT_REPLY} Sure.`)).toBe(false);
    expect(isSilentSpokenCallReply("")).toBe(false);
  });

  it("parses [SPEAK] / [SILENT] prefixed replies strictly", () => {
    expect(parsePrefixSpeakSilentReply("[SILENT]")).toEqual({ kind: "silent" });
    expect(parsePrefixSpeakSilentReply("  [SILENT]\n")).toEqual({ kind: "silent" });
    expect(parsePrefixSpeakSilentReply("[SPEAK] Checking now.")).toEqual({
      kind: "speak",
      text: "Checking now.",
    });
    expect(parsePrefixSpeakSilentReply("[SPEAK]\nLine one.\nLine two.")).toEqual({
      kind: "speak",
      text: "Line one.\nLine two.",
    });
    expect(parsePrefixSpeakSilentReply("[SPEAK]   ")).toEqual({ kind: "violation" });
    expect(parsePrefixSpeakSilentReply("[SPEAK]NoSpace")).toEqual({ kind: "violation" });
    expect(parsePrefixSpeakSilentReply("Plain unprefixed reply.")).toEqual({ kind: "violation" });
    expect(parsePrefixSpeakSilentReply("")).toEqual({ kind: "violation" });
  });
});
