import type { ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import type {
  ComposerContextId,
  OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS } from "@t3tools/contracts/speech";
import { EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  SERVER_MODEL_DICTATION_MAX_QUOTED_TEXT_CHARS,
  VOICE_TRANSCRIPTION_FAILED_MARKER,
  VOICE_TRANSCRIPTION_PENDING_MARKER,
} from "@t3tools/contracts/fork/voiceTranscription";
import type { ServerProvider } from "@t3tools/contracts/server";
import { TreeNodeId } from "@t3tools/contracts/fork/treeChat";
import { describe, expect, it } from "vite-plus/test";

import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  formatComposerContextReference,
} from "../composerContextReferences.ts";

import { createLiveVoiceContextRecord } from "./liveVoicePrompt.ts";
import {
  buildInitialVoiceTranscripts,
  buildVoiceTranscriptionChoiceRows,
  canRecordRawAudioForModel,
  decodeServerModelDictationRequest,
  defaultVoiceTranscriptionModelOptions,
  encodeServerModelDictationRequest,
  filterVoiceTranscriptionProviders,
  isSilentVoiceSamples,
  isVoiceOnlyMessage,
  modelSupportsNativeAudioInput,
  renderVoiceMessageText,
  resolveServerModelDictationStatus,
  resolveVoiceTranscriptionPickerState,
  resolveVoiceTranscriptionTarget,
  rewriteVoiceMessageForNonAudioModel,
  scopeServerModelDictationContext,
  splitVoiceMessageSegments,
  treeChatVoiceMessageId,
} from "./voiceTranscription.ts";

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
      contextId: contextId as ComposerContextId,
      label: "Voice",
      attachmentId: attachment.id,
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
    })),
  };
}

const antigravityId = ProviderInstanceId.make("antigravity");
const voiceSettings = {
  voiceTranscriptionModelSelection: null,
  providerInstances: {
    [antigravityId]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
  },
  projectSettingsOverrides: {},
};

describe("voiceTranscription shared helpers", () => {
  it("tells a voice-only message from one with typed text", () => {
    const attachment = voiceAttachment("voice-1", "recording-1734300000000.wav");
    const context = voiceContext([{ contextId: "file_voice_1", attachment }]);
    const chip = formatComposerContextReference(context.records[0]!);
    const isVoiceOnly = (text: string) =>
      isVoiceOnlyMessage({
        text,
        attachments: [attachment],
        context,
        voiceTranscripts: { "voice-1": { status: "pending", updatedAt: "2027-01-01T00:00:00Z" } },
      });
    for (const nothing of ["", chip, ATTACHMENT_ONLY_BOOTSTRAP_PROMPT]) {
      expect(isVoiceOnly(nothing)).toBe(true);
      // Claude's ultrathink effort puts a prefix on every prompt.
      expect(isVoiceOnly(`Ultrathink:\n${nothing}`)).toBe(true);
    }
    expect(isVoiceOnly(`${chip} and fix the login`)).toBe(false);
  });

  it("keeps fenced code chips literal while resolving real voice attachments", () => {
    const first = voiceAttachment("att-1", "Voice.wav");
    const second = voiceAttachment("att-2", "Voice 2.wav");
    const ctx = voiceContext([
      { contextId: "file_v1", attachment: first },
      { contextId: "file_v2", attachment: second },
    ]);
    const raw = [
      "😀 Check",
      "```md",
      "[Voice](t3-context://v1/file/file_v1)",
      "```",
      "then [Voice](t3-context://v1/file/file_v1) and [Voice](t3-context://v1/file/file_v2) 🎉",
    ].join("\n");

    const transcripts = buildInitialVoiceTranscripts({
      attachments: [first, second],
      context: ctx,
      nowIso: "2026-12-20T01:00:00.000Z",
    });
    expect(transcripts).toEqual({
      "att-1": { status: "pending", updatedAt: "2026-12-20T01:00:00.000Z" },
      "att-2": { status: "pending", updatedAt: "2026-12-20T01:00:00.000Z" },
    });

    const segments = splitVoiceMessageSegments({
      text: raw,
      attachments: [first, second],
      context: ctx,
      voiceTranscripts: transcripts,
    });
    expect(segments.filter((segment) => segment.type === "voice")).toHaveLength(2);

    const rendered = renderVoiceMessageText({
      text: raw,
      attachments: [first, second],
      context: ctx,
      voiceTranscripts: transcripts,
      mode: "display",
    });
    expect(rendered).toContain("```md\n[Voice](t3-context://v1/file/file_v1)\n```");
    expect(rendered).toContain(
      `then ${VOICE_TRANSCRIPTION_PENDING_MARKER} and ${VOICE_TRANSCRIPTION_PENDING_MARKER} 🎉`,
    );
  });

  it("transcribes the audio files of a spoken message under any name, and others by recorder name", () => {
    const wav = voiceAttachment("att-wav", "u-1-1.wav");
    const xWav: ChatFileAttachment = {
      ...voiceAttachment("att-x-wav", "meeting-1.wav"),
      mimeType: "audio/x-wav",
    };
    const m4a: ChatFileAttachment = {
      ...voiceAttachment("att-m4a", "u-1-2.m4a"),
      mimeType: "audio/mp4",
    };
    const m4aAlias: ChatFileAttachment = {
      ...voiceAttachment("att-m4a-alias", "meeting-2.m4a"),
      mimeType: "audio/m4a",
    };
    const xM4a: ChatFileAttachment = {
      ...voiceAttachment("att-x-m4a", "meeting-3.m4a"),
      mimeType: "audio/x-m4a",
    };
    const recorded: ChatFileAttachment = {
      ...voiceAttachment("att-recorded", "recording-1734300000000-51408ms.m4a"),
      mimeType: "audio/mp4",
    };
    const notes: ChatFileAttachment = {
      ...voiceAttachment("att-notes", "notes.txt"),
      mimeType: "text/plain",
    };
    const transcribed = (surface?: "meeting" | "typed") =>
      Object.keys(
        buildInitialVoiceTranscripts({
          attachments: [wav, xWav, m4a, m4aAlias, xM4a, recorded, notes],
          context: {
            version: 1,
            records: [
              {
                ...createLiveVoiceContextRecord(),
                payload: surface === undefined ? {} : { surface },
              },
            ],
          },
          nowIso: "2026-12-20T01:00:00.000Z",
        }) ?? {},
      );

    expect(transcribed("meeting")).toEqual([
      "att-wav",
      "att-x-wav",
      "att-m4a",
      "att-m4a-alias",
      "att-x-m4a",
      "att-recorded",
    ]);
    expect(transcribed()).toEqual([
      "att-wav",
      "att-x-wav",
      "att-m4a",
      "att-m4a-alias",
      "att-x-m4a",
      "att-recorded",
    ]);
    expect(transcribed("typed")).toEqual(["att-recorded"]);
  });

  it("renders attachment-only bootstrap prompts as voice markers or transcripts", () => {
    const clip = voiceAttachment("att-1");
    const pending = buildInitialVoiceTranscripts({
      attachments: [clip],
      context: undefined,
      nowIso: "2026-12-20T01:00:00.000Z",
    });

    expect(
      renderVoiceMessageText({
        text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
        attachments: [clip],
        voiceTranscripts: pending,
        mode: "display",
      }),
    ).toBe(VOICE_TRANSCRIPTION_PENDING_MARKER);
    expect(
      renderVoiceMessageText({
        text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
        attachments: [clip],
        voiceTranscripts: pending,
        mode: "completed-only",
      }),
    ).toBe("");
  });

  it("marks failed clips in the text and preserves state on edits", () => {
    const clip1 = voiceAttachment("att-1", "Voice.wav");
    const clip2 = voiceAttachment("att-2", "Voice 2.wav");
    const ctx = voiceContext([
      { contextId: "file_1", attachment: clip1 },
      { contextId: "file_2", attachment: clip2 },
    ]);
    const text = "Hi [Voice](t3-context://v1/file/file_1) + [Voice](t3-context://v1/file/file_2)";
    const completed = {
      status: "completed",
      transcript: "Done",
      updatedAt: "2026-12-20T01:00:02.000Z",
    } as const;
    const updatedAt = "2026-12-20T01:00:04.000Z";
    expect(
      renderVoiceMessageText({
        text,
        attachments: [clip1, clip2],
        context: ctx,
        voiceTranscripts: {
          "att-1": completed,
          "att-2": { status: "failed", error: "provider unavailable", updatedAt },
        },
        mode: "display",
      }),
    ).toBe(`Hi Done + ${VOICE_TRANSCRIPTION_FAILED_MARKER}`);

    const existing = { "att-1": completed, "att-2": { status: "pending", updatedAt } } as const;
    const edited = buildInitialVoiceTranscripts({
      attachments: [clip1, clip2],
      context: undefined,
      nowIso: "2026-12-20T01:00:06.000Z",
      existing,
    });
    expect(edited).toEqual(existing);
    expect(
      renderVoiceMessageText({
        text,
        attachments: [clip1, clip2],
        context: ctx,
        voiceTranscripts: edited,
        mode: "completed-only",
      }),
    ).toBe("Hi Done + ");
  });

  it("checks native audio capability and rewrites voice messages for non-audio models", () => {
    const agy = ProviderInstanceId.make("antigravity");
    const providers: ReadonlyArray<ServerProvider> = [
      {
        instanceId: agy,
        driver: ProviderDriverKind.make("antigravity"),
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-12-22T00:00:00.000Z",
        models: [
          {
            slug: "gemini-3.8-flash",
            name: "Gemini 3.8 Flash",
            isCustom: false,
            aliases: ["default"],
            supportsAudioInput: true,
            capabilities: null,
          },
          { slug: "gemini-4-carbon", name: "Gemini 4 Carbon", isCustom: false, capabilities: null },
        ],
        slashCommands: [],
        skills: [],
      },
    ];
    expect(
      modelSupportsNativeAudioInput(providers, { instanceId: agy, model: "gemini-3.8-flash" }),
    ).toBe(true);
    expect(modelSupportsNativeAudioInput(providers, { instanceId: agy, model: "default" })).toBe(
      true,
    );
    expect(
      modelSupportsNativeAudioInput(providers, { instanceId: agy, model: "gemini-4-carbon" }),
    ).toBe(false);

    const voice = voiceAttachment("att-v1", "Voice.wav");
    const image: ChatFileAttachment = {
      type: "file",
      id: "att-txt",
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 12,
    };
    const ctx: OrchestrationMessageContext = {
      version: 1,
      records: [
        ...voiceContext([{ contextId: "file_v1", attachment: voice }]).records,
        {
          version: 1,
          kind: "file",
          contextId: "file_txt" as ComposerContextId,
          label: "notes.txt",
          attachmentId: image.id,
          name: image.name,
          mimeType: image.mimeType,
          sizeBytes: image.sizeBytes,
        },
      ],
    };
    const rewritten = rewriteVoiceMessageForNonAudioModel({
      messageId: MessageId.make("msg-1"),
      text: "Please check [Voice](t3-context://v1/file/file_v1)",
      attachments: [voice, image],
      context: ctx,
      voiceTranscripts: {
        "att-v1": {
          status: "completed",
          transcript: "the login bug",
          updatedAt: "2026-12-22T00:00:00.000Z",
        },
      },
    });
    expect(rewritten.text).toBe("Please check the login bug");
    expect(rewritten.attachments).toEqual([image]);
    expect(rewritten.context?.records.map((r) => r.contextId)).toEqual(["file_txt"]);

    const spokenCommand = rewriteVoiceMessageForNonAudioModel({
      messageId: MessageId.make("msg-spoken-command"),
      text: "/review this",
      attachments: [voice],
      context: { version: 1, records: [createLiveVoiceContextRecord()] },
      voiceTranscripts: {
        "att-v1": {
          status: "completed",
          transcript: "/goal ship it, then /compact",
          updatedAt: "2026-12-22T00:00:00.000Z",
        },
      },
    });
    expect(spokenCommand.text).toBe(
      "/review this\n\n\u2060/\u2060goal ship it, then \u2060/\u2060compact",
    );

    const treeRewritten = rewriteVoiceMessageForNonAudioModel({
      messageId: treeChatVoiceMessageId(TreeNodeId.make("node-1")),
      text: "Quoted: [Voice message attached, listen to the attached audio file.]\n[Voice recording attached, listen to the attached audio file.]\nReply.",
      attachments: [voice],
      voiceTranscripts: {
        "att-v1": {
          status: "completed",
          transcript: "ship this",
          updatedAt: "2026-12-22T00:00:00.000Z",
        },
      },
    });
    expect(treeRewritten.text).toBe(
      "Quoted: [Voice message attached, listen to the attached audio file.]\nship this\nReply.",
    );
    expect(treeRewritten.attachments).toEqual([]);

    expect(
      canRecordRawAudioForModel(providers, { instanceId: agy, model: "gemini-3.8-flash" }),
    ).toBe(true);
    expect(
      canRecordRawAudioForModel(providers, { instanceId: agy, model: "gemini-4-carbon" }),
    ).toBe(false);
    expect(
      canRecordRawAudioForModel(
        providers.map((provider) => ({ ...provider, supportsVoiceTranscription: true })),
        { instanceId: agy, model: "gemini-4-carbon" },
      ),
    ).toBe(true);
    expect(
      canRecordRawAudioForModel(
        providers.map((provider) => ({
          ...provider,
          enabled: false,
          supportsVoiceTranscription: true,
        })),
        { instanceId: agy, model: "gemini-4-carbon" },
      ),
    ).toBe(false);
    expect(
      canRecordRawAudioForModel(
        providers.map((provider) => ({
          ...provider,
          status: "warning" as const,
          supportsVoiceTranscription: true,
        })),
        { instanceId: agy, model: "gemini-4-carbon" },
      ),
    ).toBe(false);
    const projectId = ProjectId.make("project-override");
    expect(
      canRecordRawAudioForModel(
        providers.map((provider) => ({ ...provider, supportsVoiceTranscription: true })),
        { instanceId: agy, model: "gemini-4-carbon" },
        {
          projectId,
          settings: {
            ...voiceSettings,
            projectSettingsOverrides: {
              [projectId]: { providerInstances: { [agy]: { enabled: false } } },
            },
          },
        },
      ),
    ).toBe(false);
    // Enabling an account for one project turns it on for the machine, not for other projects.
    const otherProjectId = ProjectId.make("project-other");
    const oneProjectOnly = {
      voiceTranscriptionModelSelection: null,
      providerInstances: {
        [agy]: { driver: ProviderDriverKind.make("antigravity"), enabled: false },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [agy]: { enabled: true } } },
      },
    };
    expect(
      [projectId, otherProjectId, null].map((candidate) =>
        canRecordRawAudioForModel(
          providers.map((provider) => ({ ...provider, supportsVoiceTranscription: true })),
          { instanceId: agy, model: "gemini-4-carbon" },
          { projectId: candidate, settings: oneProjectOnly },
        ),
      ),
    ).toEqual([true, false, false]);
    // A chosen account that is gone must not send the recording to another ready one.
    expect(
      canRecordRawAudioForModel(
        providers.map((provider) => ({ ...provider, supportsVoiceTranscription: true })),
        { instanceId: agy, model: "gemini-4-carbon" },
        {
          settings: {
            ...voiceSettings,
            voiceTranscriptionModelSelection: {
              instanceId: ProviderInstanceId.make("antigravity-work"),
              model: "gemini-3.8-flash",
            },
          },
        },
      ),
    ).toBe(false);
    expect(canRecordRawAudioForModel(providers, null)).toBe(false);
  });

  it("resolves picker state and choice rows for voice transcription models", () => {
    const agy = ProviderInstanceId.make("antigravity");
    const providers: ReadonlyArray<ServerProvider> = [
      {
        instanceId: agy,
        driver: ProviderDriverKind.make("antigravity"),
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        supportsVoiceTranscription: true,
        checkedAt: "2026-12-22T00:00:00.000Z",
        models: [
          {
            slug: "gemini-helium",
            name: "Gemini Helium",
            isCustom: false,
            supportsAudioInput: true,
            capabilities: {
              optionDescriptors: [
                {
                  id: "thinking_level",
                  label: "Thinking",
                  role: "reasoning",
                  type: "select",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium", isDefault: true },
                  ],
                },
              ],
            },
          },
          { slug: "gemini-4-carbon", name: "Gemini 4 Carbon", isCustom: false, capabilities: null },
        ],
        slashCommands: [],
        skills: [],
      },
    ];
    expect(filterVoiceTranscriptionProviders(providers)[0]?.models.map((m) => m.slug)).toEqual([
      "gemini-helium",
    ]);
    expect(defaultVoiceTranscriptionModelOptions(providers[0]!.models[0]!)).toEqual([
      { id: "thinking_level", value: "medium" },
    ]);
    expect(resolveVoiceTranscriptionPickerState(voiceSettings, providers)).toMatchObject({
      savedAvailable: true,
      selection: {
        instanceId: agy,
        model: "gemini-helium",
        options: [{ id: "thinking_level", value: "medium" }],
      },
    });
    expect(
      resolveVoiceTranscriptionPickerState(
        {
          ...voiceSettings,
          voiceTranscriptionModelSelection: { instanceId: agy, model: "gemini-4-carbon" },
        },
        providers,
      ).savedAvailable,
    ).toBe(false);
    const rows = buildVoiceTranscriptionChoiceRows(providers, {
      voiceTranscriptionModelSelection: {
        instanceId: agy,
        model: "gemini-helium",
        options: [{ id: "thinking_level", value: "low" }],
      },
      providerModelPreferences: null,
    });
    expect(rows.map((row) => [row.label, row.selected])).toEqual([
      ["Default (Gemini Helium · Medium)", false],
      ["Gemini Helium", true],
      ["Thinking: Low", true],
      ["Thinking: Medium", false],
    ]);
    expect(
      buildVoiceTranscriptionChoiceRows(providers, {
        voiceTranscriptionModelSelection: {
          instanceId: ProviderInstanceId.make("missing"),
          model: "gemini-4-neon",
        },
        providerModelPreferences: null,
      }).at(-1),
    ).toMatchObject({ label: "gemini-4-neon (unavailable)", selected: true });
    const duplicateAccounts = [
      { ...providers[0]!, displayName: "Antigravity" },
      {
        ...providers[0]!,
        instanceId: ProviderInstanceId.make("antigravity-work"),
        displayName: "Antigravity",
      },
    ];
    expect(
      buildVoiceTranscriptionChoiceRows(duplicateAccounts, {
        voiceTranscriptionModelSelection: null,
        providerModelPreferences: null,
      })
        .slice(1)
        .map((row) => row.description),
    ).toEqual(["Antigravity (antigravity)", "Antigravity (antigravity-work)"]);

    const audioCatalog: ReadonlyArray<ServerProvider> = [
      {
        ...providers[0]!,
        models: [
          providers[0]!.models[0]!,
          {
            slug: "gemini-3.8-flash",
            name: "Gemini 3.8 Flash",
            isCustom: false,
            supportsAudioInput: true,
            capabilities: null,
          },
          {
            slug: "gemini-custom",
            name: "Gemini Custom",
            isCustom: true,
            supportsAudioInput: true,
            capabilities: null,
          },
        ],
      },
    ];
    const hiddenPreferences = {
      [agy]: {
        hiddenModels: ["gemini-helium", "gemini-custom"],
        modelOrder: ["gemini-custom", "gemini-3.8-flash"],
      },
    };
    expect(
      buildVoiceTranscriptionChoiceRows(audioCatalog, {
        voiceTranscriptionModelSelection: null,
        providerModelPreferences: hiddenPreferences,
      }).map((row) => [row.label, row.selected]),
    ).toEqual([
      ["Default (Gemini Helium · Medium)", true],
      ["Gemini Custom", false],
      ["Gemini 3.8 Flash", false],
    ]);
    expect(
      buildVoiceTranscriptionChoiceRows(audioCatalog, {
        voiceTranscriptionModelSelection: {
          instanceId: agy,
          model: "gemini-helium",
          options: [{ id: "thinking_level", value: "low" }],
        },
        providerModelPreferences: hiddenPreferences,
      }).map((row) => [row.label, row.selected]),
    ).toEqual([
      ["Default (Gemini Helium · Medium)", false],
      ["Gemini Custom", false],
      ["Gemini 3.8 Flash", false],
      ["Gemini Helium", true],
      ["Thinking: Low", true],
      ["Thinking: Medium", false],
    ]);
    expect(
      buildVoiceTranscriptionChoiceRows(duplicateAccounts, {
        voiceTranscriptionModelSelection: null,
        providerModelPreferences: {
          [agy]: { hiddenModels: ["gemini-helium"], modelOrder: [] },
        },
      }).map((row) => row.key),
    ).toEqual(["default", "antigravity-work:gemini-helium"]);
  });

  it("encodes and decodes server-model dictation payloads", () => {
    const pcm16 = new Uint8Array([1, 2, 3, 4]);
    const longQuote = `  ${"x".repeat(SERVER_MODEL_DICTATION_MAX_QUOTED_TEXT_CHARS + 50)}  `;
    const decoded = decodeServerModelDictationRequest(
      encodeServerModelDictationRequest({ s16le: pcm16 }, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, {
        threadId: ThreadId.make("thread-1"),
        messageId: MessageId.make("msg-1"),
        quotedText: longQuote,
      }),
    );
    expect(decoded.encoding).toBe("pcm16");
    expect(decoded.audio).toEqual(pcm16);
    expect(decoded.context?.threadId).toBe("thread-1");
    expect(decoded.context?.messageId).toBe("msg-1");
    expect(decoded.context?.quotedText?.length).toBe(SERVER_MODEL_DICTATION_MAX_QUOTED_TEXT_CHARS);

    const m4a = new Uint8Array([0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70]);
    const decodedM4a = decodeServerModelDictationRequest(
      encodeServerModelDictationRequest({ m4a }, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS),
    );
    expect(decodedM4a.encoding).toBe("m4a");
    expect(decodedM4a.context).toBeUndefined();

    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const ctx = { threadId: ThreadId.make("t-1"), quotedText: "excerpt" };
    expect(
      scopeServerModelDictationContext({
        destinationEnvironmentId: envA,
        draftEnvironmentId: envA,
        context: ctx,
      }),
    ).toEqual(ctx);
    expect(
      scopeServerModelDictationContext({
        destinationEnvironmentId: envB,
        draftEnvironmentId: envA,
        context: ctx,
      }),
    ).toBeUndefined();

    const agy = ProviderInstanceId.make("antigravity");
    const providers: ReadonlyArray<ServerProvider> = [
      {
        instanceId: agy,
        driver: ProviderDriverKind.make("antigravity"),
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        supportsVoiceTranscription: true,
        checkedAt: "2026-12-22T00:00:00.000Z",
        models: [
          {
            slug: "gemini-helium",
            name: "Gemini Helium",
            isCustom: false,
            supportsAudioInput: true,
            capabilities: null,
          },
        ],
        slashCommands: [],
        skills: [],
      },
    ];
    const flash = { ...providers[0]!.models[0]!, slug: "gemini-3.8-flash", name: "Flash" };
    const label = (models: ServerProvider["models"], saved: string | null) => {
      const status = resolveServerModelDictationStatus(
        {
          ...voiceSettings,
          voiceTranscriptionModelSelection:
            saved === null ? null : { instanceId: agy, model: saved },
        },
        [{ ...providers[0]!, models }],
      );
      return status.available ? status.modelLabel : null;
    };
    expect(label(providers[0]!.models, null)).toBe("Default (Gemini Helium)");
    expect(label(providers[0]!.models, "missing")).toBeNull();
    expect(label([flash], null)).toBe("Default (Flash)");
    expect(label([flash], "gemini-3.8-flash-high")).toBe("Flash");
    expect(label([], null)).toBe("Default (Gemini Helium)");
    expect(label([], "gemini-helium")).toBe("Gemini Helium");
    expect(label([], "gemini-3.8-flash")).toBe("gemini-3.8-flash");
    expect(label([], "gemini-3.8-flash-high")).toBe("gemini-3.8-flash-high");
    expect(label([], "gemini-carbon")).toBeNull();
    expect(label([{ ...flash, supportsAudioInput: false }], null)).toBeNull();
    expect(
      resolveVoiceTranscriptionTarget(
        {
          ...voiceSettings,
          voiceTranscriptionModelSelection: { instanceId: agy, model: "gemini-3.8-flash-high" },
        },
        [{ ...providers[0]!, models: [flash] }],
      ),
    ).toMatchObject({ model: { slug: "gemini-3.8-flash" }, thoughtLevel: "high" });
    expect(
      resolveVoiceTranscriptionPickerState(
        {
          ...voiceSettings,
          voiceTranscriptionModelSelection: { instanceId: agy, model: "gemini-3.8-flash-high" },
        },
        [{ ...providers[0]!, models: [flash] }],
      ),
    ).toMatchObject({
      savedAvailable: true,
      selection: {
        model: "gemini-3.8-flash",
        options: [{ id: "thought_level", value: "high" }],
      },
    });

    const beforeModelList = resolveVoiceTranscriptionPickerState(
      {
        ...voiceSettings,
        voiceTranscriptionModelSelection: { instanceId: agy, model: "gemini-3.8-flash" },
      },
      [{ ...providers[0]!, models: [] }],
    );
    expect(beforeModelList.voiceProviders[0]?.models.map(({ slug }) => slug)).toEqual([
      "gemini-helium",
      "gemini-3.8-flash",
    ]);

    const projectId = ProjectId.make("project-with-voice");
    const oneProjectSettings = {
      ...voiceSettings,
      providerInstances: {
        [agy]: { driver: ProviderDriverKind.make("antigravity"), enabled: false },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [agy]: { enabled: true } } },
      },
    };
    const available = (project?: ProjectId | null) =>
      resolveServerModelDictationStatus(oneProjectSettings, providers, project).available;
    expect([available(), available(projectId), available(null)]).toEqual([true, true, false]);
  });

  it("detects silent samples without rejecting audible ones", () => {
    expect(isSilentVoiceSamples(new Float32Array(160))).toBe(true);
    expect(isSilentVoiceSamples(new Float32Array([0, 0.0005, -0.0005]))).toBe(true);
    expect(isSilentVoiceSamples(new Float32Array([0, 0.01, 0]))).toBe(false);
    const silentPcm16 = new Uint8Array(new Int16Array([0, 10, -10]).buffer);
    const audiblePcm16 = new Uint8Array(new Int16Array([0, 200, 0]).buffer);
    expect(isSilentVoiceSamples({ s16le: silentPcm16 })).toBe(true);
    expect(isSilentVoiceSamples({ s16le: audiblePcm16 })).toBe(false);
  });
});
