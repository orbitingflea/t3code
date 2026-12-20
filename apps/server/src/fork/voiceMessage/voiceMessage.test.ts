import {
  CHAT_REPLY_MESSAGE_ID_PREFIX,
  CHAT_THREAD_TAG,
  ChatAttachmentId,
  CommandId,
  ComposerContextId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
  VOICE_TRANSCRIPTION_FAILED_MARKER,
  VOICE_TRANSCRIPTION_PENDING_MARKER,
  silentTriggerMessageId,
  type ChatFileAttachment,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import {
  restoreVoiceContextTokens,
  stripPendingVoiceSpans,
  voiceMessageTextForProvider,
} from "@t3tools/shared/fork/voiceMessageSpans";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";

import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";

import {
  DEFAULT_VOICE_TRANSCRIPTION_MODEL,
  DEFAULT_VOICE_TRANSCRIPTION_THOUGHT_LEVEL,
  transcribeAudioWithAntigravity,
} from "./antigravityAudioTranscriber.ts";
import {
  AntigravityAudioRunnerRegistry,
  type AntigravityAudioAcpRuntime,
  type AntigravityAudioRunnerRegistration,
} from "./audioTranscriberRegistry.ts";
import {
  buildChatTranscriptionContext,
  buildVoiceTranscriptionPrompt,
} from "./voiceContextBuilder.ts";
import {
  applyVoiceTranscriptSlotUpdate,
  prepareUserMessageVoiceState,
} from "./voiceMessageText.ts";
import { planVoiceTranscriptUpdate } from "./voiceTranscriptCommands.ts";

const NOW = DateTime.makeUnsafe("2026-12-19T16:30:00.000Z");
const THREAD_ID = ThreadId.make("thread-voice-1");
const PROJECT_ID = ProjectId.make("project-voice-1");
const RUN_ID = RunId.make("run-voice-1");
const NODE_ID = NodeId.make("node-voice-1");
const PROVIDER_INSTANCE_ID = ProviderInstanceId.make("antigravity");
const PROVIDER_THREAD_ID = ProviderThreadId.make("pt-voice-1");

function makeVoiceAttachment(
  id: string,
  name = "Voice.wav",
  sizeBytes = 32_044,
): ChatFileAttachment {
  return {
    type: "file",
    id: ChatAttachmentId.make(id),
    name,
    mimeType: "audio/wav",
    sizeBytes,
  };
}

function makeThread(deletedAt: DateTime.Utc | null = null): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Voice thread",
    providerInstanceId: PROVIDER_INSTANCE_ID,
    modelSelection: {
      instanceId: PROVIDER_INSTANCE_ID,
      model: "gemini-4-neon",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests: [],
    activeProviderThreadId: PROVIDER_THREAD_ID,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: THREAD_ID,
    },
    forkedFrom: null,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    lastVisitedAt: NOW,
    deletedAt,
  };
}

function makeUserMessage(
  id: string,
  text: string,
  overrides: Partial<OrchestrationV2ConversationMessage> = {},
): OrchestrationV2ConversationMessage {
  return {
    createdBy: "user",
    creationSource: "web",
    id: MessageId.make(id),
    threadId: THREAD_ID,
    runId: RUN_ID,
    nodeId: NODE_ID,
    role: "user",
    text,
    attachments: [],
    streaming: false,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeUserTurnItem(
  message: OrchestrationV2ConversationMessage,
): Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> {
  return {
    createdBy: message.createdBy,
    creationSource: message.creationSource,
    id: TurnItemId.make(`turn-item:${message.id}`),
    threadId: message.threadId,
    runId: message.runId,
    nodeId: message.nodeId,
    providerThreadId: PROVIDER_THREAD_ID,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 100,
    status: "completed",
    title: null,
    startedAt: NOW,
    completedAt: NOW,
    updatedAt: NOW,
    type: "user_message",
    messageId: message.id,
    inputIntent: "turn_start",
    text: message.text,
    ...(message.context ? { context: message.context } : {}),
    attachments: message.attachments,
    ...(message.voiceTranscripts ? { voiceTranscripts: message.voiceTranscripts } : {}),
  };
}

describe("voiceMessageText", () => {
  it("writes pending marker into projection text, skips fenced code blocks in lists/blockquotes, and restores inline context tokens", () => {
    const voice = makeVoiceAttachment("att-voice-1");
    const nonVoice: ChatFileAttachment = {
      type: "file",
      id: ChatAttachmentId.make("att-notes"),
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 120,
    };
    const rawText = [
      "🎵 示例：",
      "- item",
      "  ```md",
      "  [Voice](t3-context://v1/file/file_ctx_1)",
      "  ```",
      "> ```md",
      "> [Voice](t3-context://v1/file/file_ctx_1)",
      "> ```",
      "",
      "    [Voice](t3-context://v1/file/file_ctx_1)",
      "",
      "行内代码：`[Voice](t3-context://v1/file/file_ctx_1)` 与 \\[Voice](t3-context://v1/file/file_ctx_1)",
      "真实录音：[Voice](t3-context://v1/file/file_ctx_1) 结尾",
    ].join("\n");
    const context = {
      version: 1 as const,
      records: [
        {
          version: 1 as const,
          kind: "file" as const,
          label: "Voice",
          contextId: ComposerContextId.make("file_ctx_1"),
          attachmentId: voice.id,
          name: voice.name,
          mimeType: voice.mimeType,
          sizeBytes: voice.sizeBytes,
        },
      ],
    };

    const prepared = prepareUserMessageVoiceState({
      messageId: MessageId.make("msg-1"),
      text: rawText,
      attachments: [nonVoice, voice],
      context,
      now: NOW,
    });

    expect(prepared.voiceTranscripts).toHaveLength(1);
    const slot = prepared.voiceTranscripts![0]!;
    expect(slot.attachmentId).toBe(voice.id);
    expect(slot.status).toBe("pending");
    // Code blocks, indented code, escaped brackets, and inline code remain untouched; only the real inline voice link becomes the pending marker.
    expect(prepared.text).toContain("  [Voice](t3-context://v1/file/file_ctx_1)");
    expect(prepared.text).toContain("> [Voice](t3-context://v1/file/file_ctx_1)");
    expect(prepared.text).toContain("    [Voice](t3-context://v1/file/file_ctx_1)");
    expect(prepared.text).toContain(
      "行内代码：`[Voice](t3-context://v1/file/file_ctx_1)` 与 \\[Voice](t3-context://v1/file/file_ctx_1)",
    );
    expect(prepared.text).toContain(`真实录音：${VOICE_TRANSCRIPTION_PENDING_MARKER} 结尾`);
    const cps = Array.from(prepared.text);
    expect(cps.slice(slot.start, slot.end).join("")).toBe(VOICE_TRANSCRIPTION_PENDING_MARKER);

    // Restoring voice tokens recovers the exact original composer text for provider dispatch and queued editing.
    expect(
      restoreVoiceContextTokens({
        text: prepared.text,
        context,
        voiceTranscripts: prepared.voiceTranscripts,
      }),
    ).toBe(rawText);

    // Provider dispatch keeps the original inline recording reference even after transcription completes.
    const completed = applyVoiceTranscriptSlotUpdate({
      text: prepared.text,
      entries: prepared.voiceTranscripts!,
      attachmentId: voice.id,
      status: "completed",
      transcript: "Transcribed via Helium Medium.",
      now: NOW,
    });
    expect(completed.ok).toBe(true);
    if (completed.ok) {
      expect(
        voiceMessageTextForProvider({
          text: completed.text,
          attachments: [nonVoice, voice],
          context,
          voiceTranscripts: completed.voiceTranscripts,
        }),
      ).toBe(rawText);
    }

    // Stripping pending spans hides the internal placeholder from live chat bubbles.
    expect(stripPendingVoiceSpans(prepared.text, prepared.voiceTranscripts)).toContain(
      "真实录音： 结尾",
    );

    expect(
      prepareUserMessageVoiceState({
        messageId: silentTriggerMessageId(MessageId.make("tree-chat:tc-1")),
        text: rawText,
        attachments: [voice],
        now: NOW,
      }),
    ).toEqual({ text: rawText });
  });

  it("handles detached recordings alongside literal status labels and shifts subsequent spans across failed/retry/completed", () => {
    const v1 = makeVoiceAttachment("att-1", "Voice.wav");
    const v2 = makeVoiceAttachment("att-2", "Voice 2.wav");
    const prepared = prepareUserMessageVoiceState({
      messageId: MessageId.make("msg-detached"),
      text: `Quoted ${VOICE_TRANSCRIPTION_PENDING_MARKER}`,
      attachments: [v1, v2],
      now: NOW,
    });

    expect(prepared.voiceTranscripts).toHaveLength(2);
    expect(prepared.text).toBe(
      `Quoted ${VOICE_TRANSCRIPTION_PENDING_MARKER}\n\n${VOICE_TRANSCRIPTION_PENDING_MARKER}\n${VOICE_TRANSCRIPTION_PENDING_MARKER}`,
    );
    expect(stripPendingVoiceSpans(prepared.text, prepared.voiceTranscripts)).toBe(
      `Quoted ${VOICE_TRANSCRIPTION_PENDING_MARKER}`,
    );

    const failed = applyVoiceTranscriptSlotUpdate({
      text: prepared.text,
      entries: prepared.voiceTranscripts!,
      attachmentId: v1.id,
      status: "failed",
      error: "timeout",
      now: DateTime.makeUnsafe("2026-12-19T16:30:02.000Z"),
    });
    expect(failed.ok).toBe(true);
    if (!failed.ok) return;
    expect(failed.text).toBe(
      `Quoted ${VOICE_TRANSCRIPTION_PENDING_MARKER}\n\n${VOICE_TRANSCRIPTION_FAILED_MARKER}\n${VOICE_TRANSCRIPTION_PENDING_MARKER}`,
    );
    const failedCps = Array.from(failed.text);
    expect(
      failedCps.slice(failed.voiceTranscripts[0]!.start, failed.voiceTranscripts[0]!.end).join(""),
    ).toBe(VOICE_TRANSCRIPTION_FAILED_MARKER);
    expect(
      failedCps.slice(failed.voiceTranscripts[1]!.start, failed.voiceTranscripts[1]!.end).join(""),
    ).toBe(VOICE_TRANSCRIPTION_PENDING_MARKER);

    const step1 = applyVoiceTranscriptSlotUpdate({
      text: failed.text,
      entries: failed.voiceTranscripts,
      attachmentId: v1.id,
      status: "completed",
      transcript: "第一条语音🎵",
      now: DateTime.makeUnsafe("2026-12-19T16:30:05.000Z"),
    });
    expect(step1.ok).toBe(true);
    if (!step1.ok) return;
    expect(step1.text).toBe(
      `Quoted ${VOICE_TRANSCRIPTION_PENDING_MARKER}\n\n第一条语音🎵\n${VOICE_TRANSCRIPTION_PENDING_MARKER}`,
    );
    expect(stripPendingVoiceSpans(step1.text, step1.voiceTranscripts)).toBe(
      `Quoted ${VOICE_TRANSCRIPTION_PENDING_MARKER}\n\n第一条语音🎵`,
    );

    const step2 = applyVoiceTranscriptSlotUpdate({
      text: step1.text,
      entries: step1.voiceTranscripts,
      attachmentId: v2.id,
      status: "completed",
      transcript: "第二条语音",
      now: DateTime.makeUnsafe("2026-12-19T16:30:08.000Z"),
    });
    expect(step2.ok).toBe(true);
    if (!step2.ok) return;
    expect(step2.text).toBe(
      `Quoted ${VOICE_TRANSCRIPTION_PENDING_MARKER}\n\n第一条语音🎵\n第二条语音`,
    );
    expect(stripPendingVoiceSpans(step2.text, step2.voiceTranscripts)).toBe(step2.text);
  });

  it("strips attachment-only bootstrap prompt for detached voice-only messages and handles queued edits", () => {
    const voice = makeVoiceAttachment("att-only");
    const prepared = prepareUserMessageVoiceState({
      messageId: MessageId.make("msg-only"),
      text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
      attachments: [voice],
      now: NOW,
    });
    expect(prepared.text).toBe(VOICE_TRANSCRIPTION_PENDING_MARKER);
    expect(prepared.voiceTranscripts?.[0]).toMatchObject({
      start: 0,
      end: Array.from(VOICE_TRANSCRIPTION_PENDING_MARKER).length,
      status: "pending",
    });
    expect(stripPendingVoiceSpans(prepared.text, prepared.voiceTranscripts)).toBe("");

    const done = applyVoiceTranscriptSlotUpdate({
      text: prepared.text,
      entries: prepared.voiceTranscripts!,
      attachmentId: voice.id,
      status: "completed",
      transcript: "transcribed audio",
      now: NOW,
    });
    expect(done.ok).toBe(true);
    if (!done.ok) return;
    expect(done.text).toBe("transcribed audio");
  });
});

describe("voiceContextBuilder", () => {
  it("builds bounded prior visible dialogue context excluding hidden/system messages", () => {
    const messages: Array<OrchestrationV2ConversationMessage> = [
      makeUserMessage("m1", "Let's tune the Tree Chat layout."),
      {
        ...makeUserMessage("m2", "Sure, we can keep zoom continuous."),
        role: "assistant",
        createdBy: "agent",
      },
      makeUserMessage(silentTriggerMessageId(MessageId.make("internal-1")), "Hidden trigger text"),
      makeUserMessage("m3", "System notice", { createdBy: "system" }),
      makeUserMessage("m-later-steer", "PRIVATE_FUTURE", {
        createdAt: DateTime.makeUnsafe("2026-12-19T16:30:01.000Z"),
      }),
      makeUserMessage("m4", VOICE_TRANSCRIPTION_PENDING_MARKER),
      makeUserMessage("m5", "Later message that must not appear in m4 context"),
    ];

    const context = buildChatTranscriptionContext({
      thread: makeThread(),
      messages,
      beforeMessageId: MessageId.make("m4"),
      maxTurns: 8,
      maxChars: 3_000,
    });

    expect(context).toContain("User: Let's tune the Tree Chat layout.");
    expect(context).toContain("Assistant: Sure, we can keep zoom continuous.");
    expect(context).not.toContain("Hidden trigger text");
    expect(context).not.toContain("System notice");
    expect(context).not.toContain("PRIVATE_FUTURE");
    expect(context).not.toContain("Later message");

    const chatModeMessages: Array<OrchestrationV2ConversationMessage> = [
      makeUserMessage("c1", "User question"),
      {
        ...makeUserMessage("msg:internal-trace", "INTERNAL-ONLY-TRACE"),
        role: "assistant",
        createdBy: "agent",
      },
      {
        ...makeUserMessage(`${CHAT_REPLY_MESSAGE_ID_PREFIX}1`, "VISIBLE-REPLY"),
        role: "assistant",
        createdBy: "agent",
      },
      makeUserMessage("c2", VOICE_TRANSCRIPTION_PENDING_MARKER),
    ];
    const chatModeContext = buildChatTranscriptionContext({
      thread: { ...makeThread(), tags: [CHAT_THREAD_TAG] },
      messages: chatModeMessages,
      beforeMessageId: MessageId.make("c2"),
    });
    expect(chatModeContext).toContain("User: User question");
    expect(chatModeContext).toContain("Assistant: VISIBLE-REPLY");
    expect(chatModeContext).not.toContain("INTERNAL-ONLY-TRACE");
    expect(buildVoiceTranscriptionPrompt(context)).toContain("<conversation_context>");
  });
});

describe("planVoiceTranscriptUpdate", () => {
  it("replaces message and turn item text in place on completion, keeps raw audio, and rejects post-completion edits", () => {
    const voice = makeVoiceAttachment("att-1");
    const initial = makeUserMessage("m1", VOICE_TRANSCRIPTION_PENDING_MARKER, {
      attachments: [voice],
      voiceTranscripts: [
        {
          attachmentId: voice.id,
          fileName: voice.name,
          status: "pending",
          start: 0,
          end: VOICE_TRANSCRIPTION_PENDING_MARKER.length,
          updatedAt: "2026-12-19T16:30:00.000Z",
        },
      ],
    });
    const turnItem = makeUserTurnItem(initial);

    const planned = planVoiceTranscriptUpdate({
      command: {
        type: "voice.transcript.update",
        commandId: CommandId.make("cmd-1"),
        threadId: THREAD_ID,
        messageId: initial.id,
        attachmentId: voice.id,
        status: "completed",
        text: "Hello from voice",
      },
      thread: makeThread(),
      existingMessage: initial,
      existingTurnItems: [turnItem],
      now: DateTime.makeUnsafe("2026-12-19T16:30:05.000Z"),
    });

    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.events).toHaveLength(2);
    const messageEvent = planned.events[0]!;
    const itemEvent = planned.events[1]!;
    expect(messageEvent.type).toBe("message.updated");
    if (messageEvent.type === "message.updated") {
      expect(messageEvent.payload.text).toBe("Hello from voice");
      expect(messageEvent.payload.attachments).toEqual([voice]);
      expect(messageEvent.payload.createdAt).toEqual(NOW);
      expect(messageEvent.payload.voiceTranscripts?.[0]).toMatchObject({
        status: "completed",
        start: 0,
        end: "Hello from voice".length,
      });

      const rejected = planVoiceTranscriptUpdate({
        command: {
          type: "voice.transcript.update",
          commandId: CommandId.make("cmd-2"),
          threadId: THREAD_ID,
          messageId: initial.id,
          attachmentId: voice.id,
          status: "failed",
          error: "late failure",
        },
        thread: makeThread(),
        existingMessage: messageEvent.payload,
        existingTurnItems: [],
        now: DateTime.makeUnsafe("2026-12-19T16:30:09.000Z"),
      });
      expect(rejected.ok).toBe(false);
    }
    expect(itemEvent.type).toBe("turn-item.updated");
    if (itemEvent.type === "turn-item.updated" && itemEvent.payload.type === "user_message") {
      expect(itemEvent.payload.text).toBe("Hello from voice");
      expect(itemEvent.payload.attachments).toEqual([voice]);
      expect(itemEvent.payload.voiceTranscripts?.[0]?.status).toBe("completed");
    }
  });

  it("updates marker text on failure and restores pending marker on retry", () => {
    const voice = makeVoiceAttachment("att-1");
    const initial = makeUserMessage("m1", VOICE_TRANSCRIPTION_PENDING_MARKER, {
      attachments: [voice],
      voiceTranscripts: [
        {
          attachmentId: voice.id,
          fileName: voice.name,
          status: "pending",
          start: 0,
          end: VOICE_TRANSCRIPTION_PENDING_MARKER.length,
          updatedAt: "2026-12-19T16:30:00.000Z",
        },
      ],
    });
    const failed = planVoiceTranscriptUpdate({
      command: {
        type: "voice.transcript.update",
        commandId: CommandId.make("cmd-fail"),
        threadId: THREAD_ID,
        messageId: initial.id,
        attachmentId: voice.id,
        status: "failed",
        error: "upstream timeout",
      },
      thread: makeThread(),
      existingMessage: initial,
      existingTurnItems: [],
      now: DateTime.makeUnsafe("2026-12-19T16:30:06.000Z"),
    });
    expect(failed.ok).toBe(true);
    if (!failed.ok || failed.events[0]?.type !== "message.updated") return;
    const failedMessage = failed.events[0].payload;
    expect(failedMessage.text).toBe(VOICE_TRANSCRIPTION_FAILED_MARKER);
    expect(failedMessage.voiceTranscripts?.[0]).toMatchObject({
      status: "failed",
      start: 0,
      end: VOICE_TRANSCRIPTION_FAILED_MARKER.length,
      error: "upstream timeout",
    });

    const retried = planVoiceTranscriptUpdate({
      command: {
        type: "voice.transcript.update",
        commandId: CommandId.make("cmd-retry"),
        threadId: THREAD_ID,
        messageId: initial.id,
        attachmentId: voice.id,
        status: "pending",
      },
      thread: makeThread(),
      existingMessage: failedMessage,
      existingTurnItems: [],
      now: DateTime.makeUnsafe("2026-12-19T16:30:10.000Z"),
    });
    expect(retried.ok).toBe(true);
    if (!retried.ok || retried.events[0]?.type !== "message.updated") return;
    expect(retried.events[0].payload.text).toBe(VOICE_TRANSCRIPTION_PENDING_MARKER);
    expect(retried.events[0].payload.voiceTranscripts?.[0]?.status).toBe("pending");
    expect(retried.events[0].payload.voiceTranscripts?.[0]?.error).toBeUndefined();
  });
});

effectIt.layer(NodeServices.layer)("transcribeAudioWithAntigravity", (itLayer) => {
  itLayer.effect(
    "selects Helium Medium, sends text context + raw audio block, and returns transcript",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-test-" });
        const wavPath = path.join(tmpDir, "Voice.wav");
        const wav = encodeSpeechWav(new Float32Array(1600));
        yield* fs.writeFile(wavPath, wav);

        const sessionId = "11111111-1111-4111-8111-111111111111";
        let selectedModel: string | undefined;
        let selectedConfig: { id: string; value: string | boolean } | undefined;
        let capturedPrompt: ReadonlyArray<unknown> = [];
        let updateHandler:
          | ((notification: {
              readonly sessionId: string;
              readonly update: {
                readonly sessionUpdate: string;
                readonly content: { readonly type: string; readonly text: string };
              };
            }) => Effect.Effect<void>)
          | undefined;

        let nextStopReason: "end_turn" | "max_tokens" | "refusal" | "max_turn_requests" =
          "end_turn";
        const fakeRuntime: AntigravityAudioAcpRuntime = {
          start: () =>
            Effect.succeed({
              sessionId,
              initializeResult: {
                protocolVersion: 1,
                agentCapabilities: {
                  promptCapabilities: { audio: true },
                },
              },
              sessionSetupResult: { sessionId },
              modelConfigId: "model",
              configOptions: [],
            } as unknown as Effect.Success<ReturnType<AntigravityAudioAcpRuntime["start"]>>),
          setMode: () => Effect.succeed({}),
          getConfigOptions: Effect.succeed([
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "gemini-4-neon",
              options: [
                { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                { value: "gemini-helium", name: "Gemini Helium" },
              ],
            },
            {
              id: "thought_level",
              name: "Thought Level",
              category: "thought_level",
              type: "select",
              currentValue: "high",
              options: [
                { value: "low", name: "Low" },
                { value: "medium", name: "Medium" },
                { value: "high", name: "High" },
              ],
            },
          ] as Effect.Success<AntigravityAudioAcpRuntime["getConfigOptions"]>),
          getEvents: () => Stream.empty,
          setModel: (model) =>
            Effect.sync(() => {
              selectedModel = model;
            }),
          setConfigOption: (id, value) =>
            Effect.sync(() => {
              selectedConfig = { id, value };
              return { configOptions: [] };
            }),
          prompt: (req) =>
            Effect.gen(function* () {
              capturedPrompt = req.prompt;
              if (updateHandler !== undefined) {
                yield* updateHandler({
                  sessionId,
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "Transcribed via Helium Medium." },
                  },
                });
              }
              return { stopReason: nextStopReason };
            }),
          cancel: Effect.void,
          handleSessionUpdate: (handler) =>
            Effect.sync(() => {
              updateHandler = handler as typeof updateHandler;
            }),
          handleRequestPermission: () => Effect.void,
          handleElicitation: () => Effect.void,
          handleReadTextFile: () => Effect.void,
          handleWriteTextFile: () => Effect.void,
          handleCreateTerminal: () => Effect.void,
          handleTerminalOutput: () => Effect.void,
          handleTerminalWaitForExit: () => Effect.void,
          handleTerminalKill: () => Effect.void,
          handleTerminalRelease: () => Effect.void,
          handleUnknownExtRequest: () => Effect.void,
        };

        const runner: AntigravityAudioRunnerRegistration = {
          profileDirectory: tmpDir,
          environment: {},
          makeRuntime: () => Effect.succeed(fakeRuntime),
          withProcess: (_stop, task) => task,
        };

        const result = yield* Effect.gen(function* () {
          const registry = yield* AntigravityAudioRunnerRegistry;
          yield* registry.register(runner);
          return yield* transcribeAudioWithAntigravity({
            audioPath: wavPath,
            mimeType: "audio/wav",
            contextText: "User: Prior context",
          });
        }).pipe(Effect.scoped, Effect.provide(AntigravityAudioRunnerRegistry.layer));

        expect(result).toBe("Transcribed via Helium Medium.");
        expect(selectedModel).toBe(DEFAULT_VOICE_TRANSCRIPTION_MODEL);
        expect(selectedConfig).toEqual({
          id: "thought_level",
          value: DEFAULT_VOICE_TRANSCRIPTION_THOUGHT_LEVEL,
        });
        expect(capturedPrompt).toHaveLength(2);
        expect(capturedPrompt[0]).toMatchObject({ type: "text" });
        expect(capturedPrompt[1]).toEqual({
          type: "audio",
          data: Buffer.from(wav).toString("base64"),
          mimeType: "audio/wav",
        });

        for (const earlyStop of ["max_tokens", "refusal", "max_turn_requests"] as const) {
          nextStopReason = earlyStop;
          const failure = yield* Effect.gen(function* () {
            const registry = yield* AntigravityAudioRunnerRegistry;
            yield* registry.register(runner);
            return yield* Effect.flip(
              transcribeAudioWithAntigravity({
                audioPath: wavPath,
                mimeType: "audio/wav",
                contextText: "",
              }),
            );
          }).pipe(Effect.scoped, Effect.provide(AntigravityAudioRunnerRegistry.layer));
          expect(failure.message).toContain(earlyStop);
        }
      }),
  );
});

const queuedVoiceInstanceId = ProviderInstanceId.make("codex");
const queuedVoiceModelSelection = { instanceId: queuedVoiceInstanceId, model: "gpt-5.1-codex" };
const queuedVoiceAdapter = {
  instanceId: queuedVoiceInstanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: (input) =>
    Effect.succeed({
      instanceId: queuedVoiceInstanceId,
      driver: ProviderDriverKind.make("codex"),
      providerSessionId: input.providerSessionId,
      providerSession: {
        id: input.providerSessionId,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: queuedVoiceInstanceId,
        status: "ready",
        cwd: input.runtimePolicy.cwd,
        model: queuedVoiceModelSelection.model,
        capabilities: CodexProviderCapabilities,
        createdAt: NOW,
        updatedAt: NOW,
        lastError: null,
      },
      events: Stream.never,
    } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime),
} as ProviderAdapter.ProviderAdapter["Service"];
const queuedVoiceDatabase = SqlitePersistence.layerMemory;
const queuedVoiceTestLayer = Layer.mergeAll(
  queuedVoiceDatabase,
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(queuedVoiceDatabase),
  ),
  ProviderReplayHarness.layerWithRegistry(
    { name: "queued-voice-edit" },
    ProviderAdapterRegistry.layerFromAdapters([queuedVoiceAdapter]),
    { databaseLayer: queuedVoiceDatabase, runEffectWorker: false },
  ),
);

effectIt.layer(queuedVoiceTestLayer)("queued voice edit and promote-to-steer", (itLayer) => {
  itLayer.effect(
    "editing a completed queued voice message and promoting it to steer never re-appends a pending marker",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:queued-voice-edit");
        const driver = ProviderDriverKind.make("codex");

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:queued-voice-create"),
          threadId,
          projectId: ProjectId.make("project:queued-voice-edit"),
          title: "Queued voice edit",
          modelSelection: queuedVoiceModelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:queued-voice-active"),
          threadId,
          messageId: MessageId.make("msg:queued-voice-active"),
          text: "Start active run",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        const activeProjection = yield* projections.getThreadProjection(threadId);
        const activeRun = activeProjection.runs[0]!;
        const activeSessionId = activeProjection.providerThreads[0]!.providerSessionId!;
        yield* providerSessions.open({
          threadId,
          providerSessionId: activeSessionId,
          modelSelection: queuedVoiceModelSelection,
          runtimePolicy: {
            cwd: process.cwd(),
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        yield* projections.apply({
          id: EventId.make("event:queued-voice-active-session"),
          type: "provider-session.attached",
          threadId,
          occurredAt: now,
          payload: {
            id: activeSessionId,
            driver,
            providerInstanceId: queuedVoiceInstanceId,
            status: "ready",
            cwd: process.cwd(),
            model: queuedVoiceModelSelection.model,
            capabilities: CodexProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
        });
        yield* projections.apply({
          id: EventId.make("event:queued-voice-active-run"),
          type: "run.updated",
          threadId,
          runId: activeRun.id,
          occurredAt: now,
          payload: { ...activeRun, status: "running", startedAt: now },
        });
        yield* projections.apply({
          id: EventId.make("event:queued-voice-active-turn"),
          type: "provider-turn.updated",
          threadId,
          runId: activeRun.id,
          occurredAt: now,
          payload: {
            id: ProviderTurnId.make("pturn:queued-voice-active"),
            providerThreadId: activeRun.providerThreadId!,
            nodeId: activeRun.rootNodeId!,
            runAttemptId: activeRun.activeAttemptId!,
            nativeTurnRef: { driver, nativeId: "native:queued-voice-active", strength: "strong" },
            ordinal: 1,
            status: "running",
            startedAt: now,
            completedAt: null,
          },
        });

        const voice = makeVoiceAttachment("att-queued-voice-1");
        const queuedMessageId = MessageId.make("msg:queued-voice-1");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:queued-voice-send"),
          threadId,
          messageId: queuedMessageId,
          text: "[Voice](t3-context://v1/file/ctx_queued_1)",
          attachments: [voice],
          context: {
            version: 1,
            records: [
              {
                version: 1,
                kind: "file",
                label: "Voice",
                contextId: ComposerContextId.make("ctx_queued_1"),
                attachmentId: voice.id,
                name: voice.name,
                mimeType: voice.mimeType,
                sizeBytes: voice.sizeBytes,
              },
            ],
          },
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });

        const queuedRun = (yield* projections.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === queuedMessageId,
        )!;
        expect(queuedRun.status).toBe("queued");

        yield* orchestrator.dispatch({
          type: "voice.transcript.update",
          commandId: CommandId.make("cmd:queued-voice-complete"),
          threadId,
          messageId: queuedMessageId,
          attachmentId: voice.id,
          status: "completed",
          text: "Fix foo",
        });

        // Editing around the voice chip after completion preserves both the transcript and audio.
        yield* orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make("cmd:queued-voice-edit-keep"),
          threadId,
          runId: queuedRun.id,
          text: "[Voice](t3-context://v1/file/ctx_queued_1) plus detail",
          attachments: [voice],
        });

        const afterKeepEdit = (yield* projections.getThreadProjection(threadId)).messages.find(
          (message) => message.id === queuedMessageId,
        )!;
        expect(afterKeepEdit.text).toBe("Fix foo plus detail");
        expect(afterKeepEdit.attachments).toEqual([voice]);
        expect(afterKeepEdit.voiceTranscripts).toHaveLength(1);
        expect(afterKeepEdit.voiceTranscripts?.[0]).toMatchObject({
          attachmentId: voice.id,
          status: "completed",
          start: 0,
          end: "Fix foo".length,
        });

        // Removing the voice chip and saving plain text drops the voice slot cleanly.
        yield* orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make("cmd:queued-voice-edit"),
          threadId,
          runId: queuedRun.id,
          text: "Fix bar",
          attachments: [],
        });

        const afterEdit = (yield* projections.getThreadProjection(threadId)).messages.find(
          (message) => message.id === queuedMessageId,
        )!;
        expect(afterEdit.text).toBe("Fix bar");
        expect(afterEdit.voiceTranscripts).toBeUndefined();
        expect(afterEdit.attachments).toEqual([]);

        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("cmd:queued-voice-promote"),
          threadId,
          queuedRunId: queuedRun.id,
          targetRunId: activeRun.id,
        });

        const afterPromote = yield* projections.getThreadProjection(threadId);
        const promotedMessage = afterPromote.messages.find(
          (message) => message.id === queuedMessageId,
        )!;
        const promotedItem = afterPromote.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === queuedMessageId,
        )!;
        expect(promotedMessage.text).toBe("Fix bar");
        expect(promotedMessage.voiceTranscripts).toBeUndefined();
        expect(promotedItem.type === "user_message" ? promotedItem.text : "").toBe("Fix bar");
        expect(promotedMessage.text).not.toContain(VOICE_TRANSCRIPTION_PENDING_MARKER);

        // Returning an already-prepared steer voice message to the queue preserves its single voice slot without duplicating it.
        const steerVoice = makeVoiceAttachment("att-steer-requeue");
        const steerMessageId = MessageId.make("msg:steer-requeue");
        const steerContext = {
          version: 1 as const,
          records: [
            {
              version: 1 as const,
              kind: "file" as const,
              label: "Voice",
              contextId: ComposerContextId.make("ctx_steer_requeue"),
              attachmentId: steerVoice.id,
              name: steerVoice.name,
              mimeType: steerVoice.mimeType,
              sizeBytes: steerVoice.sizeBytes,
            },
          ],
        };
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:steer-voice-send"),
          threadId,
          messageId: steerMessageId,
          text: "🌙 [Voice](t3-context://v1/file/ctx_steer_requeue) end",
          attachments: [steerVoice],
          context: steerContext,
          dispatchMode: { type: "steer_active", targetRunId: activeRun.id },
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "voice.transcript.update",
          commandId: CommandId.make("cmd:steer-voice-complete"),
          threadId,
          messageId: steerMessageId,
          attachmentId: steerVoice.id,
          status: "completed",
          text: "Steered audio",
        });
        const steerBeforeRequeue = (yield* projections.getThreadProjection(threadId)).messages.find(
          (message) => message.id === steerMessageId,
        )!;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:steer-voice-requeue"),
          threadId,
          messageId: steerMessageId,
          steerFollowUpOfRunId: activeRun.id,
          text: steerBeforeRequeue.text,
          attachments: steerBeforeRequeue.attachments,
          context: steerContext,
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const steerAfterRequeue = (yield* projections.getThreadProjection(threadId)).messages.find(
          (message) => message.id === steerMessageId,
        )!;
        expect(steerAfterRequeue.text).toBe("🌙 Steered audio end");
        expect(steerAfterRequeue.voiceTranscripts).toHaveLength(1);
        expect(steerAfterRequeue.voiceTranscripts?.[0]).toMatchObject({
          attachmentId: steerVoice.id,
          status: "completed",
          start: Array.from("🌙 ").length,
          end: Array.from("🌙 Steered audio").length,
        });
      }),
  );
});
