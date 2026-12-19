import {
  ChatAttachmentId,
  CommandId,
  ComposerContextId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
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
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_VOICE_TRANSCRIPTION_MODEL,
  DEFAULT_VOICE_TRANSCRIPTION_THOUGHT_LEVEL,
  transcribeAudioWithAntigravity,
} from "./antigravityAudioTranscriber.ts";
import type {
  AntigravityAudioAcpRuntime,
  AntigravityAudioRunnerRegistration,
} from "./audioTranscriberRegistry.ts";
import {
  buildChatTranscriptionContext,
  buildVoiceTranscriptionPrompt,
} from "./voiceContextBuilder.ts";
import {
  applyVoiceTranscriptToMessageText,
  formatUserMessageTextWithVoiceTranscripts,
  initialVoiceTranscriptsFields,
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
  it("stamps pending voiceTranscripts for voice WAV attachments and skips silent triggers", () => {
    const voice = makeVoiceAttachment("att-voice-1");
    const nonVoice: ChatFileAttachment = {
      type: "file",
      id: ChatAttachmentId.make("att-notes"),
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 120,
    };
    const fields = initialVoiceTranscriptsFields({
      messageId: MessageId.make("msg-1"),
      attachments: [nonVoice, voice],
      context: {
        version: 1,
        records: [
          {
            version: 1,
            kind: "file",
            label: "Voice",
            contextId: ComposerContextId.make("file_ctx_1"),
            attachmentId: voice.id,
            name: voice.name,
            mimeType: voice.mimeType,
            sizeBytes: voice.sizeBytes,
          },
        ],
      },
      now: NOW,
    });

    expect(fields.voiceTranscripts).toEqual([
      {
        attachmentId: voice.id,
        fileName: "Voice.wav",
        status: "pending",
        contextId: "file_ctx_1",
        updatedAt: "2026-12-19T16:30:00.000Z",
      },
    ]);

    expect(
      initialVoiceTranscriptsFields({
        messageId: silentTriggerMessageId(MessageId.make("tree-chat:tc-1")),
        attachments: [voice],
        now: NOW,
      }),
    ).toEqual({});
  });

  it("replaces inline voice context references in place and preserves surrounding text", () => {
    const updated = applyVoiceTranscriptToMessageText({
      text: "Before [Voice](t3-context://v1/file/file_1) and [Voice 2](t3-context://v1/file/file_2)",
      entry: {
        attachmentId: ChatAttachmentId.make("att-1"),
        fileName: "Voice.wav",
        status: "pending",
        contextId: "file_1",
        updatedAt: "2026-12-19T16:30:00.000Z",
      },
      transcript: "first spoken part",
    });

    expect(updated).toBe("Before first spoken part and [Voice 2](t3-context://v1/file/file_2)");
  });

  it("strips attachment-only bootstrap prompt when no inline token exists", () => {
    const updated = applyVoiceTranscriptToMessageText({
      text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
      entry: {
        attachmentId: ChatAttachmentId.make("att-1"),
        fileName: "Voice.wav",
        status: "pending",
        updatedAt: "2026-12-19T16:30:00.000Z",
      },
      transcript: "transcribed audio",
    });

    expect(updated).toBe("transcribed audio");
  });

  it("formats pending, failed, and completed voice messages explicitly for views and exports", () => {
    expect(
      formatUserMessageTextWithVoiceTranscripts({
        text: "[Voice](t3-context://v1/file/file_1)",
        voiceTranscripts: [
          {
            attachmentId: ChatAttachmentId.make("att-1"),
            fileName: "Voice.wav",
            contextId: "file_1",
            status: "pending",
            updatedAt: "2026-12-19T16:30:00.000Z",
          },
        ],
      }),
    ).toBe(VOICE_TRANSCRIPTION_PENDING_MARKER);

    expect(
      formatUserMessageTextWithVoiceTranscripts({
        text: "[Voice](t3-context://v1/file/file_1)",
        voiceTranscripts: [
          {
            attachmentId: ChatAttachmentId.make("att-1"),
            fileName: "Voice.wav",
            contextId: "file_1",
            status: "failed",
            error: "timeout",
            updatedAt: "2026-12-19T16:30:00.000Z",
          },
        ],
      }),
    ).toBe(VOICE_TRANSCRIPTION_FAILED_MARKER);

    expect(
      formatUserMessageTextWithVoiceTranscripts({
        text: "Final spoken text",
        voiceTranscripts: [
          {
            attachmentId: ChatAttachmentId.make("att-1"),
            fileName: "Voice.wav",
            contextId: "file_1",
            status: "completed",
            text: "Final spoken text",
            updatedAt: "2026-12-19T16:30:00.000Z",
          },
        ],
      }),
    ).toBe("Final spoken text");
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
      makeUserMessage("m4", "[Voice](t3-context://v1/file/file_4)"),
      makeUserMessage("m5", "Later message that must not appear in m4 context"),
    ];

    const context = buildChatTranscriptionContext({
      messages,
      beforeMessageId: MessageId.make("m4"),
      maxTurns: 8,
      maxChars: 3_000,
    });

    expect(context).toContain("User: Let's tune the Tree Chat layout.");
    expect(context).toContain("Assistant: Sure, we can keep zoom continuous.");
    expect(context).not.toContain("Hidden trigger text");
    expect(context).not.toContain("System notice");
    expect(context).not.toContain("Later message");
    expect(buildVoiceTranscriptionPrompt(context)).toContain("<conversation_context>");
  });
});

describe("planVoiceTranscriptUpdate", () => {
  it("replaces message and turn item text in place on completion while keeping raw audio attachment", () => {
    const voice = makeVoiceAttachment("att-1");
    const initial = makeUserMessage("m1", "[Voice](t3-context://v1/file/file_1)", {
      attachments: [voice],
      voiceTranscripts: [
        {
          attachmentId: voice.id,
          fileName: voice.name,
          contextId: "file_1",
          status: "pending",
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
      expect(messageEvent.payload.voiceTranscripts?.[0]?.status).toBe("completed");
      expect(messageEvent.payload.voiceTranscripts?.[0]?.text).toBe("Hello from voice");
    }
    expect(itemEvent.type).toBe("turn-item.updated");
    if (itemEvent.type === "turn-item.updated" && itemEvent.payload.type === "user_message") {
      expect(itemEvent.payload.text).toBe("Hello from voice");
      expect(itemEvent.payload.attachments).toEqual([voice]);
      expect(itemEvent.payload.voiceTranscripts?.[0]?.status).toBe("completed");
    }
  });

  it("preserves original text and records error on failure, then clears error on retry", () => {
    const voice = makeVoiceAttachment("att-1");
    const initial = makeUserMessage("m1", "[Voice](t3-context://v1/file/file_1)", {
      attachments: [voice],
      voiceTranscripts: [
        {
          attachmentId: voice.id,
          fileName: voice.name,
          contextId: "file_1",
          status: "pending",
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
    expect(failedMessage.text).toBe("[Voice](t3-context://v1/file/file_1)");
    expect(failedMessage.voiceTranscripts?.[0]?.status).toBe("failed");
    expect(failedMessage.voiceTranscripts?.[0]?.error).toBe("upstream timeout");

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
              return { stopReason: "end_turn" as const };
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

        const result = yield* transcribeAudioWithAntigravity({
          audioPath: wavPath,
          mimeType: "audio/wav",
          contextText: "User: Prior context",
          runner,
        });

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
      }),
  );
});
