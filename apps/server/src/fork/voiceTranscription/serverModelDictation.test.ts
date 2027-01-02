import { assert, it } from "@effect/vitest";
import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS } from "@t3tools/contracts/speech";
import { MessageId, PlanId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { VoiceMessageTranscriptApplyOutcome } from "@t3tools/contracts/fork/voiceTranscription";
import { type TreeChatNode, TreeNodeId } from "@t3tools/contracts/fork/treeChat";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  encodeServerModelDictationRequest,
  NO_VOICE_DETECTED_TRANSCRIPT,
} from "@t3tools/shared/fork/voiceTranscription";
import * as Effect from "effect/Effect";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { transcribeServerModelDictation } from "./serverModelDictation.ts";
import type { VoiceTranscriber } from "./voiceTranscriptionRunner.ts";

const projectId = ProjectId.make("project-dictation");
const threadId = ThreadId.make("thread-dictation");
const brokenThreadId = ThreadId.make("thread-unreadable");
const pcm16Samples = new Uint8Array(new Int16Array([0, 1200, -1200, 800]).buffer);
const validM4aBytes = new Uint8Array([
  0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20, 0x00, 0x00, 0x00, 0x00,
  0x69, 0x73, 0x6f, 0x6d,
]);

type Dictation = Parameters<typeof transcribeServerModelDictation>[0];

const userItem = (id: string, text: string) =>
  ({
    type: "user_message",
    messageId: MessageId.make(id),
    text,
    attachments: [],
  }) as unknown as OrchestrationV2TurnItem;
const assistantItem = (id: string, text: string) =>
  ({
    type: "assistant_message",
    messageId: MessageId.make(id),
    text,
    streaming: false,
  }) as unknown as OrchestrationV2TurnItem;
const proposedPlanItem = (id: string, markdown: string, streaming = false) =>
  ({
    type: "proposed_plan",
    planId: PlanId.make(id),
    markdown,
    streaming,
  }) as unknown as OrchestrationV2TurnItem;

function makeProjections(
  timeline: ReadonlyArray<OrchestrationV2TurnItem>,
): Dictation["projections"] {
  const thread = { id: threadId, projectId, deletedAt: null, tags: [] };
  return {
    getThreadRecords: (id: ThreadId) =>
      id === threadId
        ? Effect.succeed({ thread: thread as unknown as OrchestrationV2AppThread })
        : id === brokenThreadId
          ? new ProjectionStore.ProjectionStoreReadError({ threadId: id, cause: "disk" })
          : new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId: id }),
    getTimelinePage: (
      _id: ThreadId,
      { afterPosition = -1, limit }: ProjectionStore.ProjectionTimelinePageOptions,
    ) => {
      const rows = timeline
        .map((item, position) => ({ item, position }))
        .filter((row) => row.position > afterPosition);
      return Effect.succeed({
        items: rows.slice(0, limit),
        totalItems: timeline.length,
        hasMore: rows.length > limit,
        hasEarlier: afterPosition >= 0,
      });
    },
  } as unknown as Dictation["projections"];
}

it.effect("transcribes standalone, chat, citation, tree-chat, and m4a dictation", () =>
  Effect.gen(function* () {
    const calls: Array<Parameters<VoiceTranscriber["transcribeAudio"]>[0]> = [];
    let outcome: VoiceMessageTranscriptApplyOutcome = {
      status: "completed",
      transcript: "cleaned heelium transcript",
    };
    const parentNode = {
      id: TreeNodeId.make("tree-parent-1"),
      threadId,
      role: "assistant",
      text: "Check the TreeChatStore query plan.",
      parents: [],
      seq: 1,
    } as unknown as TreeChatNode;
    const cited = MessageId.make("msg-2");
    const projections = makeProjections([
      userItem("msg-1", "Inspect VoiceSettingsPanel."),
      assistantItem(cited, "VoiceSettingsPanel binds chooseAudioDestination."),
      userItem("msg-3", "Later unrelated turn."),
      proposedPlanItem("plan-1", "Completed plan for VoiceSettingsPanel.", false),
      proposedPlanItem("plan-2", "Partial streaming plan markdown.", true),
    ]);
    const run = (payload: Uint8Array) =>
      transcribeServerModelDictation({
        payload,
        projections,
        trees: {
          getTree: () =>
            Effect.succeed({ threadId, nodes: [parentNode], compactions: [], latestSeq: 1 }),
        },
        transcriber: {
          transcribeAudio: (request) => {
            calls.push(request);
            return Effect.succeed(outcome);
          },
        },
      });

    assert.strictEqual(
      yield* run(
        encodeServerModelDictationRequest(
          { s16le: pcm16Samples },
          DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        ),
      ),
      "cleaned heelium transcript",
    );
    assert.strictEqual(calls[0]?.mimeType, "audio/wav");
    assert.isNull(calls[0]?.projectId);
    assert.isFalse(calls[0]?.prompt.includes("Recent conversation context"));

    assert.strictEqual(
      yield* run(
        encodeServerModelDictationRequest(
          { s16le: pcm16Samples },
          {
            ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
            speechLanguage: "zh",
            speechRemoveFillerWords: false,
            speechCorrectionWord: "sorry",
            speechCustomWords: [{ term: "Helium", aliases: ["heelium"] }],
          },
          { threadId, projectId },
        ),
      ),
      "cleaned Helium transcript",
    );
    assert.isTrue(calls[1]?.prompt.includes("Later unrelated turn."));
    assert.isTrue(calls[1]?.prompt.includes("Completed plan for VoiceSettingsPanel."));
    assert.isFalse(calls[1]?.prompt.includes("Partial streaming plan markdown."));
    assert.isTrue(calls[1]?.prompt.includes("Helium (aliases: heelium)"));
    assert.isTrue(calls[1]?.prompt.includes('preserve the correction cue "sorry"'));
    assert.isTrue(calls[1]?.prompt.includes("Expected spoken language hint: zh"));

    yield* run(
      encodeServerModelDictationRequest(
        { s16le: pcm16Samples },
        DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        { threadId, messageId: cited, quotedText: "chooseAudioDestination" },
      ),
    );
    assert.isTrue(
      calls[2]?.prompt.includes("Quoted excerpt being commented on:\nchooseAudioDestination"),
    );
    assert.isTrue(calls[2]?.prompt.includes("VoiceSettingsPanel binds chooseAudioDestination."));
    assert.isFalse(calls[2]?.prompt.includes("Later unrelated turn."));

    yield* run(
      encodeServerModelDictationRequest(
        { s16le: pcm16Samples },
        DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        { threadId, messageId: MessageId.make("missing-msg"), quotedText: "stale quote" },
      ),
    );
    assert.isFalse(calls[3]?.prompt.includes("Recent conversation context"));

    yield* run(
      encodeServerModelDictationRequest(
        { m4a: validM4aBytes },
        DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        {
          threadId,
          treeParentNodeId: parentNode.id,
          quotedText: "TreeChatStore query plan",
        },
      ),
    );
    assert.strictEqual(calls[4]?.mimeType, "audio/mp4");
    assert.deepEqual(calls[4]?.audioBytes, validM4aBytes);
    assert.isTrue(calls[4]?.prompt.includes("Check the TreeChatStore query plan."));

    const invalid = yield* Effect.flip(
      run(
        encodeServerModelDictationRequest(
          { m4a: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) },
          DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        ),
      ),
    );
    assert.strictEqual(invalid._tag, "ServerModelDictationInvalidAudioError");

    const activeProjectId = ProjectId.make("project-active");
    yield* run(
      encodeServerModelDictationRequest(
        { s16le: pcm16Samples },
        DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        { threadId, projectId: activeProjectId, messageId: cited, quotedText: "moved draft quote" },
      ),
    );
    assert.strictEqual(calls.at(-1)?.projectId, activeProjectId);
    assert.isTrue(calls.at(-1)?.prompt.includes("moved draft quote"));
    assert.isFalse(calls.at(-1)?.prompt.includes("Recent conversation context"));

    // Without a citation the thread's own project decides, even after the thread moved.
    yield* run(
      encodeServerModelDictationRequest(
        { s16le: pcm16Samples },
        DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        { threadId, projectId: activeProjectId },
      ),
    );
    assert.strictEqual(calls.at(-1)?.projectId, projectId);
    assert.isTrue(calls.at(-1)?.prompt.includes("Later unrelated turn."));

    const callsBeforeUnreadable = calls.length;
    const unreadable = yield* Effect.flip(
      run(
        encodeServerModelDictationRequest(
          { s16le: pcm16Samples },
          DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          { threadId: brokenThreadId },
        ),
      ),
    );
    assert.strictEqual(unreadable._tag, "ServerModelDictationError");
    assert.lengthOf(calls, callsBeforeUnreadable);

    const plain = encodeServerModelDictationRequest(
      { m4a: validM4aBytes },
      DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
    );
    outcome = { status: "completed", transcript: NO_VOICE_DETECTED_TRANSCRIPT };
    assert.strictEqual(yield* run(plain), "");
    outcome = { status: "failed", error: "No provider." };
    assert.strictEqual((yield* Effect.flip(run(plain))).message, "No provider.");
  }),
);

it.effect("keeps private assistant output out of a long conversation's context", () =>
  Effect.gen(function* () {
    const prompts: Array<string> = [];
    const cited = MessageId.make("msg-cited");
    yield* transcribeServerModelDictation({
      payload: encodeServerModelDictationRequest(
        { s16le: pcm16Samples },
        DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        { threadId, messageId: cited, quotedText: "excerpt" },
      ),
      projections: makeProjections([
        userItem("msg-private", "Your raw output stays private; reply via bridge."),
        userItem("msg-before", "Asked before the citation."),
        assistantItem(cited, "Raw private notes."),
        ...Array.from({ length: 600 }, (_, index) =>
          userItem(`msg-later-${index}`, "Asked later."),
        ),
      ]),
      trees: { getTree: () => Effect.die("Tree Chat is not part of this dictation.") },
      transcriber: {
        transcribeAudio: (request) => {
          prompts.push(request.prompt);
          return Effect.succeed({ status: "completed", transcript: "done" });
        },
      },
    });
    assert.include(prompts[0], "Asked before the citation.");
    assert.notInclude(prompts[0], "Asked later.");
    assert.notInclude(prompts[0], "Raw private notes.");
  }),
);

it.effect("includes heard spoken replies in chat transcription context", () =>
  Effect.gen(function* () {
    const prompts: Array<string> = [];
    const spokenItem = (
      toolName: string,
      output: unknown,
      status: "completed" | "running" | "failed" = "completed",
    ) =>
      ({
        type: "dynamic_tool",
        toolName,
        status,
        input: { text: "Still speaking live." },
        output,
      }) as unknown as OrchestrationV2TurnItem;
    yield* transcribeServerModelDictation({
      payload: encodeServerModelDictationRequest(
        { s16le: pcm16Samples },
        DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        { threadId },
      ),
      projections: makeProjections([
        userItem("msg-1", "Check the deploy status."),
        spokenItem("mcp__t3-code__voice_speak", {
          spokenMessage: {
            status: "completed",
            text: "Canary rollout is healthy.",
            heardCount: 1,
            totalSentences: 1,
            cutoffCharIndex: "Canary rollout is healthy.".length,
          },
        }),
        spokenItem("t3-code.voice_release_draft", {
          spokenMessage: {
            status: "interrupted",
            text: "First spoken sentence. Second unheard sentence.",
            heardCount: 1,
            totalSentences: 2,
            cutoffCharIndex: "First spoken sentence.".length,
            interruptReason: "barge_in",
          },
        }),
        spokenItem("t3-code.voice_speak", {
          spokenMessage: {
            status: "interrupted",
            text: "Unheard interrupted sentence.",
            heardCount: 0,
            totalSentences: 1,
            cutoffCharIndex: 0,
          },
        }),
        spokenItem("t3-code.voice_speak", null, "running"),
        spokenItem("t3-code.voice_speak", { isError: true }, "failed"),
      ]),
      trees: { getTree: () => Effect.die("Tree Chat is not part of this dictation.") },
      transcriber: {
        transcribeAudio: (request) => {
          prompts.push(request.prompt);
          return Effect.succeed({ status: "completed", transcript: "done" });
        },
      },
    });
    assert.include(prompts[0], "Canary rollout is healthy.");
    assert.include(prompts[0], "First spoken sentence.");
    assert.notInclude(prompts[0], "Second unheard sentence");
    assert.notInclude(prompts[0], "Unheard interrupted sentence");
    assert.notInclude(prompts[0], "Still speaking live");
  }),
);
