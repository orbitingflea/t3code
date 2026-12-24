import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS } from "@t3tools/contracts/speech";
import { MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { TreeNodeId } from "@t3tools/contracts/fork/treeChat";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import {
  encodeServerModelDictationRequest,
  NO_VOICE_DETECTED_TRANSCRIPT,
} from "@t3tools/shared/fork/voiceTranscription";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { ensureTreeChatSchema, insertTreeChatNode } from "../treeChat/TreeChatStore.ts";
import {
  transcribeServerModelDictation,
  type DictationThreadRecordsReader,
} from "./serverModelDictation.ts";
import type { VoiceTranscriptionInstanceRegistry } from "./voiceTranscriptionRunner.ts";

const projectId = ProjectId.make("project-dictation");
const threadId = ThreadId.make("thread-dictation");
const agyInstanceId = ProviderInstanceId.make("antigravity");
const pcm16Samples = new Uint8Array(new Int16Array([0, 1200, -1200, 800]).buffer);
const validM4aBytes = new Uint8Array([
  0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20, 0x00, 0x00, 0x00, 0x00,
  0x69, 0x73, 0x6f, 0x6d,
]);

function makeMessage(
  id: string,
  role: "user" | "assistant",
  text: string,
  createdAt: string,
  runId: RunId | null = null,
): OrchestrationV2ConversationMessage {
  return {
    id: MessageId.make(id),
    threadId,
    runId,
    nodeId: null,
    role,
    text,
    attachments: [],
    streaming: false,
    createdBy: role === "user" ? "user" : "agent",
    creationSource: role === "user" ? "web" : "provider",
    createdAt: DateTime.makeUnsafe(createdAt),
    updatedAt: DateTime.makeUnsafe(createdAt),
  };
}

function makeProjections(
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  runs: ReadonlyArray<OrchestrationV2Run> = [],
  requestedFields: Array<ReadonlyArray<"messages" | "runs">> = [],
): DictationThreadRecordsReader {
  return {
    getThreadRecords: (_id, fields) => {
      requestedFields.push(fields);
      return Effect.succeed({
        thread: { projectId, deletedAt: null },
        ...(fields.includes("messages") ? { messages } : {}),
        ...(fields.includes("runs") ? { runs } : {}),
      });
    },
  };
}

function makeInstances(
  transcribeVoice: NonNullable<ProviderInstance["transcribeVoice"]>,
): VoiceTranscriptionInstanceRegistry {
  return {
    listInstances: Effect.succeed([
      {
        instanceId: agyInstanceId,
        driverKind: ProviderDriverKind.make("antigravity"),
        enabled: true,
        transcribeVoice,
      },
    ]),
  };
}

it.effect(
  "transcribes standalone, chat, citation, tree-chat, m4a, and unavailable-model cases",
  () =>
    Effect.gen(function* () {
      const calls: Array<{
        readonly mimeType: string;
        readonly prompt: string;
        readonly model: string;
        readonly thoughtLevel: string;
        readonly audioBytes: Uint8Array;
      }> = [];
      const instances = makeInstances((request) => {
        calls.push(request);
        return Effect.succeed("cleaned heelium transcript");
      });
      const sql = yield* SqlClient.SqlClient;
      yield* ensureTreeChatSchema(sql);
      const { node: parentNode } = yield* insertTreeChatNode(sql, {
        id: TreeNodeId.make("tree-parent-1"),
        threadId,
        role: "assistant",
        text: "Check the TreeChatStore query plan.",
        parents: [],
        quote: null,
        sourceRunId: null,
        editedFromId: null,
        createdAt: "2026-12-22T10:00:00.000Z",
        clientRequestId: null,
      });
      const rolledBackRunId = RunId.make("run-rolled-back");
      const msg1 = makeMessage(
        "msg-1",
        "user",
        "Inspect VoiceSettingsPanel.",
        "2026-12-22T10:00:00.000Z",
      );
      const msg2 = makeMessage(
        "msg-2",
        "assistant",
        "VoiceSettingsPanel binds chooseAudioDestination.",
        "2026-12-22T10:00:05.000Z",
      );
      const msgRolledBack = makeMessage(
        "msg-rb",
        "user",
        "Rolled back secret draft.",
        "2026-12-22T10:00:07.000Z",
        rolledBackRunId,
      );
      const msg3 = makeMessage(
        "msg-3",
        "user",
        "Later unrelated turn.",
        "2026-12-22T10:00:10.000Z",
      );
      const requestedFields: Array<ReadonlyArray<"messages" | "runs">> = [];
      const projections = makeProjections(
        [msg1, msg2, msgRolledBack, msg3],
        [{ id: rolledBackRunId, status: "rolled_back" } as OrchestrationV2Run],
        requestedFields,
      );
      const run = (
        payload: Uint8Array,
        serverSettings: Option.Option<
          ServerSettings.ServerSettingsService["Service"]
        > = Option.none(),
      ) =>
        transcribeServerModelDictation({
          payload,
          sql,
          projections,
          instances,
          hostEnv: {},
          providerRegistry: Option.none(),
          serverSettings,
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
      assert.strictEqual(calls[0]?.model, "gemini-helium");
      assert.strictEqual(calls[0]?.thoughtLevel, "medium");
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
      assert.isFalse(calls[1]?.prompt.includes("Rolled back secret draft."));
      assert.isTrue(calls[1]?.prompt.includes("Helium (aliases: heelium)"));
      assert.isTrue(calls[1]?.prompt.includes('preserve the correction cue "sorry"'));
      assert.isTrue(calls[1]?.prompt.includes("Expected spoken language hint: zh"));

      yield* run(
        encodeServerModelDictationRequest(
          { s16le: pcm16Samples },
          DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          { threadId, messageId: msg2.id, quotedText: "chooseAudioDestination" },
        ),
      );
      assert.isTrue(calls[2]?.prompt.includes("Quoted excerpt being commented on:"));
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
      assert.deepEqual(requestedFields.at(-1), []);

      const invalid = yield* Effect.flip(
        run(
          encodeServerModelDictationRequest(
            { m4a: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) },
            DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          ),
        ),
      );
      assert.strictEqual(invalid._tag, "ServerModelDictationInvalidAudioError");

      const settingsService = yield* ServerSettings.ServerSettingsService.pipe(
        Effect.provide(
          ServerSettings.ServerSettingsService.layerTest({
            ...DEFAULT_SERVER_SETTINGS,
            voiceTranscriptionModelSelection: {
              instanceId: ProviderInstanceId.make("missing-account"),
              model: "gemini-helium",
            },
          }),
        ),
      );
      const unavailable = yield* Effect.flip(
        run(
          encodeServerModelDictationRequest(
            { s16le: pcm16Samples },
            DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          ),
          Option.some(settingsService),
        ),
      );
      assert.strictEqual(unavailable._tag, "ServerModelDictationError");
      assert.isTrue(unavailable.message.includes("unavailable"));

      const activeProjectId = ProjectId.make("project-active");
      const disabledActiveSettings = yield* ServerSettings.ServerSettingsService.pipe(
        Effect.provide(
          ServerSettings.ServerSettingsService.layerTest({
            ...DEFAULT_SERVER_SETTINGS,
            projectSettingsOverrides: {
              [activeProjectId]: {
                providerInstances: { [agyInstanceId]: { enabled: false } },
              },
            },
          }),
        ),
      );
      const crossProjectBlocked = yield* Effect.flip(
        run(
          encodeServerModelDictationRequest(
            { s16le: pcm16Samples },
            DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
            { threadId, projectId: activeProjectId, messageId: msg2.id, quotedText: "excerpt" },
          ),
          Option.some(disabledActiveSettings),
        ),
      );
      assert.strictEqual(crossProjectBlocked._tag, "ServerModelDictationError");

      const disabledSourceSettings = yield* ServerSettings.ServerSettingsService.pipe(
        Effect.provide(
          ServerSettings.ServerSettingsService.layerTest({
            ...DEFAULT_SERVER_SETTINGS,
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: { [agyInstanceId]: { enabled: false } },
              },
            },
          }),
        ),
      );
      assert.strictEqual(
        yield* run(
          encodeServerModelDictationRequest(
            { s16le: pcm16Samples },
            DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
            { threadId, projectId: activeProjectId, messageId: msg2.id, quotedText: "excerpt" },
          ),
          Option.some(disabledSourceSettings),
        ),
        "cleaned heelium transcript",
      );
      assert.isTrue(calls.at(-1)?.prompt.includes("excerpt"));
      assert.isFalse(calls.at(-1)?.prompt.includes("Recent conversation context"));

      const callsBeforeSilent = calls.length;
      const silentPcm16 = new Uint8Array(new Int16Array(160).buffer);
      assert.strictEqual(
        yield* run(
          encodeServerModelDictationRequest(
            { s16le: silentPcm16 },
            DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          ),
        ),
        "",
      );
      assert.strictEqual(calls.length, callsBeforeSilent);

      const noSpeechResult = yield* transcribeServerModelDictation({
        payload: encodeServerModelDictationRequest(
          { m4a: validM4aBytes },
          DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        ),
        sql,
        projections,
        instances: makeInstances(() => Effect.succeed(NO_VOICE_DETECTED_TRANSCRIPT)),
        hostEnv: {},
        providerRegistry: Option.none(),
        serverSettings: Option.none(),
      });
      assert.strictEqual(noSpeechResult, "");
    }).pipe(Effect.provide(Layer.mergeAll(SqlitePersistence.layerMemory, NodeServices.layer))),
);
