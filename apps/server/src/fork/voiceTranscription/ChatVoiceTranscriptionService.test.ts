import { NodeServices } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
  VOICE_TRANSCRIPTION_FAILED_ERROR_CODE,
  type ChatFileAttachment,
  type ComposerContextId,
  type OrchestrationMessageContext,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import {
  createLiveVoiceContextRecord,
  LIVE_VOICE_FINALIZE_ONLY_TEXT,
} from "@t3tools/shared/fork/liveVoicePrompt";
import {
  NO_VOICE_DETECTED_TRANSCRIPT,
  renderVoiceMessageText,
} from "@t3tools/shared/fork/voiceTranscription";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadForkService from "../../orchestration-v2/ThreadForkService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import { buildAntigravityModelsFromSession } from "../../provider/AntigravityProvider.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import { antigravityModelSupportsAudioInput } from "@t3tools/shared/fork/voiceTranscription";
import { transcribeVoiceAttachment } from "./voiceTranscriptionRunner.ts";
import * as ChatVoiceTranscriptionService from "./ChatVoiceTranscriptionService.ts";
import {
  prepareCarriedVoiceItemForNonAudioModel,
  prepareVoiceMessageForDelivery,
} from "./VoiceTurnDelivery.ts";

const instanceId = ProviderInstanceId.make("codex");
const antigravityInstanceId = ProviderInstanceId.make("antigravity");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for voice transcription tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

const wavBytes = encodeSpeechWav(new Float32Array(1_600).fill(0.1));

function makeVoiceAttachment(id: string, name = "Voice.wav"): ChatFileAttachment {
  return {
    type: "file",
    id,
    name,
    mimeType: "audio/wav",
    sizeBytes: wavBytes.byteLength,
  };
}

function makeVoiceContext(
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

function makeProviderInstanceRegistryLayer(
  transcribeVoice: NonNullable<ProviderInstance["transcribeVoice"]>,
) {
  const antigravityInstance = {
    instanceId: antigravityInstanceId,
    driverKind: ProviderDriverKind.make("antigravity"),
    enabled: true,
    transcribeVoice,
  } as ProviderInstance;
  return Layer.effect(
    ProviderInstanceRegistry.ProviderInstanceRegistry,
    Effect.gen(function* () {
      const changes = yield* PubSub.unbounded<void>();
      return ProviderInstanceRegistry.ProviderInstanceRegistry.of({
        getInstance: (id) =>
          Effect.succeed(id === antigravityInstanceId ? antigravityInstance : undefined),
        listInstances: Effect.succeed([antigravityInstance]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.fromPubSub(changes),
        subscribeChanges: PubSub.subscribe(changes),
      });
    }),
  );
}

function makeBaseLayer(name: string, baseDir: string) {
  const layerDatabase = SqlitePersistence.layerMemory;
  const serverConfigLayer = ServerConfig.layerTest(baseDir, baseDir);
  const harnessLayer = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  return Layer.mergeAll(
    serverConfigLayer,
    McpProviderSessions.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
    EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
    ThreadForkService.layer,
    harnessLayer,
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, layerDatabase)));
}

function makeTestLayer(
  name: string,
  baseDir: string,
  transcribeVoice: NonNullable<ProviderInstance["transcribeVoice"]>,
) {
  return ChatVoiceTranscriptionService.layer.pipe(
    Layer.provideMerge(makeBaseLayer(name, baseDir)),
    Layer.provide(makeProviderInstanceRegistryLayer(transcribeVoice)),
  );
}

const seedProjectAndThread = Effect.fn("voiceTranscriptionTest.seed")(function* (
  projectId: ProjectId,
  threadId: ThreadId,
  workspaceRoot: string,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const now = DateTime.formatIso(yield* DateTime.now);
  yield* projects.apply({
    sequence: 0,
    eventId: EventId.make(`event:project:${projectId}`),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: now,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Voice Test",
      workspaceRoot,
      defaultModelSelection: modelSelection,
      scripts: [],
      createdAt: now,
      updatedAt: now,
    },
  });
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`cmd:thread:${threadId}`),
    threadId,
    projectId,
    title: "Voice Thread",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
});

const writeVoiceAttachmentFile = Effect.fn("voiceTranscriptionTest.writeAttachment")(function* (
  attachment: ChatFileAttachment,
) {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment });
  assert.isNotNull(filePath);
  yield* fs.makeDirectory(path.dirname(filePath!), { recursive: true });
  yield* fs.writeFile(filePath!, wavBytes);
});

const waitForVoiceMessage = Effect.fn("voiceTranscriptionTest.waitForVoiceMessage")(function* (
  threadId: ThreadId,
  messageId: MessageId,
  ready: (message: OrchestrationV2ConversationMessage) => boolean,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const waiter = yield* orchestrator.streamDomainEvents.pipe(
    Stream.filter(
      (event): event is Extract<OrchestrationV2DomainEvent, { readonly type: "message.updated" }> =>
        event.type === "message.updated" &&
        event.threadId === threadId &&
        event.payload.id === messageId &&
        ready(event.payload),
    ),
    Stream.map((event) => event.payload),
    Stream.runHead,
    Effect.forkChild,
  );
  yield* Effect.yieldNow;

  const existing = (yield* projections.getThreadRecords(threadId, ["messages"])).messages.find(
    (candidate) => candidate.id === messageId,
  );
  if (existing !== undefined && ready(existing)) {
    yield* Fiber.interrupt(waiter);
    return existing;
  }

  return yield* Fiber.join(waiter).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.die("Domain event stream ended before voice transcription updated"),
        onSome: Effect.succeed,
      }),
    ),
  );
});

it.effect(
  "transcribes consecutive chat voice messages sequentially with prior transcript context",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-seq-" });
      const prompts: Array<string> = [];

      const layer = makeTestLayer("voice-seq", baseDir, ({ prompt }) => {
        prompts.push(prompt);
        return Effect.succeed(
          prompts.length === 1 ? "First voice message" : "Follow-up voice message",
        );
      });

      yield* Effect.gen(function* () {
        const projectId = ProjectId.make("proj-voice-seq");
        const threadId = ThreadId.make("thread-voice-seq");
        yield* seedProjectAndThread(projectId, threadId, baseDir);

        const att1 = makeVoiceAttachment("thread-voice-seq-att1", "Voice.wav");
        const att2 = makeVoiceAttachment("thread-voice-seq-att2", "Voice 2.wav");
        yield* writeVoiceAttachmentFile(att1);
        yield* writeVoiceAttachmentFile(att2);

        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;

        const msg1Id = MessageId.make("msg-voice-1");
        const msg2Id = MessageId.make("msg-voice-2");

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:voice-1"),
          threadId,
          messageId: msg1Id,
          text: "[Voice](t3-context://v1/file/file_v1)",
          attachments: [att1],
          context: makeVoiceContext([{ contextId: "file_v1", attachment: att1 }]),
          dispatchMode: { type: "queue_after_active" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });
        const initialMsg1UpdatedAt = (yield* projections.getThreadRecords(threadId, [
          "messages",
        ])).messages.find((m) => m.id === msg1Id)!.updatedAt;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:hidden-agent"),
          threadId,
          messageId: MessageId.make("msg-hidden-agent"),
          text: "Secret inter-agent context",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          modelSelection,
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: ThreadId.make("thread-other-agent"),
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:voice-2"),
          threadId,
          messageId: msg2Id,
          text: "Context: [Voice](t3-context://v1/file/file_v2)",
          attachments: [att2],
          context: makeVoiceContext([{ contextId: "file_v2", attachment: att2 }]),
          dispatchMode: { type: "queue_after_active" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });

        yield* waitForVoiceMessage(
          threadId,
          msg2Id,
          (message) => message.voiceTranscripts?.[att2.id]?.status === "completed",
        );

        assert.lengthOf(prompts, 2);
        assert.notInclude(prompts[0]!, "Secret inter-agent context");
        assert.notInclude(prompts[0]!, "First voice message");
        assert.notInclude(prompts[1]!, "Secret inter-agent context");
        assert.include(prompts[1]!, "User: First voice message");

        const after = yield* projections.getThreadRecords(threadId, ["messages", "turnItems"]);
        const firstMsg = after.messages.find((m) => m.id === msg1Id)!;
        const secondMsg = after.messages.find((m) => m.id === msg2Id)!;
        assert.strictEqual(firstMsg.text, "[Voice](t3-context://v1/file/file_v1)");
        assert.strictEqual(
          DateTime.toEpochMillis(firstMsg.updatedAt),
          DateTime.toEpochMillis(initialMsg1UpdatedAt),
        );
        assert.strictEqual(firstMsg.voiceTranscripts?.[att1.id]?.status, "completed");
        assert.strictEqual(firstMsg.voiceTranscripts?.[att1.id]?.transcript, "First voice message");
        const searchRow = yield* sql<{ readonly search_text: string | null }>`
          SELECT search_text FROM orchestration_v2_projection_messages WHERE message_id = ${msg1Id}
        `;
        assert.strictEqual(searchRow[0]?.search_text, "First voice message");
        assert.strictEqual(
          renderVoiceMessageText({
            text: secondMsg.text,
            attachments: secondMsg.attachments,
            context: secondMsg.context,
            voiceTranscripts: secondMsg.voiceTranscripts,
            mode: "display",
          }),
          "Context: Follow-up voice message",
        );

        const firstTurnItem = after.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === msg1Id,
        );
        assert.isDefined(firstTurnItem);
        assert.strictEqual(firstTurnItem!.status, "completed");
        assert.strictEqual(
          firstTurnItem!.type === "user_message"
            ? firstTurnItem!.voiceTranscripts?.[att1.id]?.transcript
            : "",
          "First voice message",
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "marks failed transcriptions, supports retry, and preserves completed transcripts on queued edits",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-retry-" });
      let attempt = 0;

      const layer = makeTestLayer("voice-retry", baseDir, () => {
        attempt += 1;
        if (attempt === 1) {
          return Effect.fail(
            new ProviderDriverError({
              driver: ProviderDriverKind.make("antigravity"),
              instanceId: antigravityInstanceId,
              detail: "Temporary provider failure",
            }),
          );
        }
        return Effect.succeed("Recovered transcript");
      });

      yield* Effect.gen(function* () {
        const projectId = ProjectId.make("proj-voice-retry");
        const threadId = ThreadId.make("thread-voice-retry");
        yield* seedProjectAndThread(projectId, threadId, baseDir);

        const att1 = makeVoiceAttachment("thread-voice-retry-att1", "Voice.wav");
        const att2 = makeVoiceAttachment("thread-voice-retry-att2", "Voice 2.wav");
        yield* writeVoiceAttachmentFile(att1);
        yield* writeVoiceAttachmentFile(att2);

        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const service = yield* ChatVoiceTranscriptionService.ChatVoiceTranscriptionService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;

        const msg1Id = MessageId.make("msg-voice-fail");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:voice-fail"),
          threadId,
          messageId: msg1Id,
          text: "[Voice](t3-context://v1/file/file_fail)",
          attachments: [att1],
          context: makeVoiceContext([{ contextId: "file_fail", attachment: att1 }]),
          dispatchMode: { type: "queue_after_active" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });

        const failedMsg = yield* waitForVoiceMessage(
          threadId,
          msg1Id,
          (message) => message.voiceTranscripts?.[att1.id]?.status === "failed",
        );
        assert.strictEqual(failedMsg.voiceTranscripts?.[att1.id]?.status, "failed");

        const retryRes = yield* service.retryMessage({ threadId, messageId: msg1Id });
        assert.isTrue(retryRes.retried);

        const recoveredMsg = yield* waitForVoiceMessage(
          threadId,
          msg1Id,
          (message) => message.voiceTranscripts?.[att1.id]?.status === "completed",
        );
        assert.strictEqual(
          recoveredMsg.voiceTranscripts?.[att1.id]?.transcript,
          "Recovered transcript",
        );

        const noopRetry = yield* service.retryMessage({ threadId, messageId: msg1Id });
        assert.isFalse(noopRetry.retried);

        const msg2Id = MessageId.make("msg-voice-queued");
        const queuedCtx = makeVoiceContext([{ contextId: "file_q2", attachment: att2 }]);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:voice-q2"),
          threadId,
          messageId: msg2Id,
          text: "Draft: [Voice](t3-context://v1/file/file_q2)",
          attachments: [att2],
          context: queuedCtx,
          dispatchMode: { type: "queue_after_active" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });

        const queuedMsgBefore = yield* waitForVoiceMessage(
          threadId,
          msg2Id,
          (message) => message.voiceTranscripts?.[att2.id]?.status === "completed",
        );
        const beforeEdit = yield* projections.getThreadRecords(threadId, ["runs"]);
        const queuedRun = beforeEdit.runs.find((r) => r.userMessageId === msg2Id)!;

        yield* orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make("cmd:voice-q2-edit"),
          threadId,
          runId: queuedRun.id,
          text: "Edited: [Voice](t3-context://v1/file/file_q2)!",
          attachments: [att2],
          context: queuedCtx,
        });

        const afterEdit = yield* projections.getThreadRecords(threadId, ["messages"]);
        const editedMsg = afterEdit.messages.find((m) => m.id === msg2Id)!;
        assert.strictEqual(editedMsg.text, "Edited: [Voice](t3-context://v1/file/file_q2)!");
        assert.strictEqual(
          editedMsg.voiceTranscripts?.[att2.id]?.transcript,
          "Recovered transcript",
        );
        assert.isAtLeast(
          DateTime.toEpochMillis(editedMsg.updatedAt),
          DateTime.toEpochMillis(queuedMsgBefore.updatedAt),
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("recovers pending chat voice messages on startup scan", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-recover-" });
    const baseLayer = makeBaseLayer("voice-recover", baseDir);

    yield* Effect.gen(function* () {
      const projectId = ProjectId.make("proj-voice-recover");
      const threadId = ThreadId.make("thread-voice-recover");
      yield* seedProjectAndThread(projectId, threadId, baseDir);

      const att = makeVoiceAttachment("thread-voice-recover-att1", "Voice.wav");
      yield* writeVoiceAttachmentFile(att);

      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const msgId = MessageId.make("msg-voice-recover-1");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:voice-recover-1"),
        threadId,
        messageId: msgId,
        text: "[Voice](t3-context://v1/file/file_rec)",
        attachments: [att],
        context: makeVoiceContext([{ contextId: "file_rec", attachment: att }]),
        dispatchMode: { type: "queue_after_active" },
        modelSelection,
        createdBy: "user",
        creationSource: "web",
      });

      const msg = yield* waitForVoiceMessage(
        threadId,
        msgId,
        (message) => message.voiceTranscripts?.[att.id]?.status === "completed",
      ).pipe(
        Effect.provide(
          ChatVoiceTranscriptionService.layer.pipe(
            Layer.provide(
              makeProviderInstanceRegistryLayer(() => Effect.succeed("Recovered after restart")),
            ),
          ),
        ),
      );

      assert.strictEqual(msg.voiceTranscripts?.[att.id]?.status, "completed");
      assert.strictEqual(msg.voiceTranscripts?.[att.id]?.transcript, "Recovered after restart");
    }).pipe(Effect.provide(baseLayer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "skips unstarted cancelled regular chat voice messages while transcribing started cancelled runs",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-cancelled-" });
      const baseLayer = makeBaseLayer("voice-cancelled", baseDir);
      const prompts: Array<string> = [];

      yield* Effect.gen(function* () {
        const projectId = ProjectId.make("proj-voice-cancelled");
        const threadId = ThreadId.make("thread-voice-cancelled");
        yield* seedProjectAndThread(projectId, threadId, baseDir);

        const startedCancelledAtt = makeVoiceAttachment(
          "thread-voice-cancelled-att0",
          "Voice 3.wav",
        );
        const cancelledAtt = makeVoiceAttachment("thread-voice-cancelled-att1", "Voice.wav");
        const activeAtt = makeVoiceAttachment("thread-voice-cancelled-att2", "Voice 2.wav");
        yield* writeVoiceAttachmentFile(startedCancelledAtt);
        yield* writeVoiceAttachmentFile(cancelledAtt);
        yield* writeVoiceAttachmentFile(activeAtt);

        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;

        const startedCancelledMsgId = MessageId.make("msg-1-started-cancelled");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:busy-turn"),
          threadId,
          messageId: startedCancelledMsgId,
          text: "[Voice](t3-context://v1/file/file_started_cancelled)",
          attachments: [startedCancelledAtt],
          context: makeVoiceContext([
            { contextId: "file_started_cancelled", attachment: startedCancelledAtt },
          ]),
          dispatchMode: { type: "queue_after_active" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });

        const cancelledMsgId = MessageId.make("msg-2-voice-cancelled");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:voice-cancelled"),
          threadId,
          messageId: cancelledMsgId,
          text: "[Voice](t3-context://v1/file/file_cancelled)",
          attachments: [cancelledAtt],
          context: makeVoiceContext([{ contextId: "file_cancelled", attachment: cancelledAtt }]),
          dispatchMode: { type: "queue_after_active" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });

        const runsBeforeCancel = (yield* projections.getThreadRecords(threadId, ["runs"])).runs;
        const startedRun = runsBeforeCancel.find(
          (run) => run.userMessageId === startedCancelledMsgId,
        );
        const queuedRun = runsBeforeCancel.find((run) => run.userMessageId === cancelledMsgId);
        assert.isDefined(startedRun);
        assert.isDefined(queuedRun);
        yield* orchestrator.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make("cmd:cancel-voice-queued"),
          threadId,
          runId: queuedRun!.id,
        });

        const startedNow = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          UPDATE orchestration_v2_projection_runs
          SET status = 'cancelled',
              completed_at = ${startedNow},
              payload_json = json_set(
                payload_json,
                '$.status', 'cancelled',
                '$.startedAt', ${startedNow},
                '$.completedAt', ${startedNow}
              )
          WHERE run_id = ${startedRun!.id}
        `;

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:later-turn"),
          threadId,
          messageId: MessageId.make("msg-3-later-turn"),
          text: "Later turn context after cancellation",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });

        const activeMsgId = MessageId.make("msg-4-voice-active");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:voice-active"),
          threadId,
          messageId: activeMsgId,
          text: "[Voice](t3-context://v1/file/file_active)",
          attachments: [activeAtt],
          context: makeVoiceContext([{ contextId: "file_active", attachment: activeAtt }]),
          dispatchMode: { type: "queue_after_active" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });

        const completedActive = yield* waitForVoiceMessage(
          threadId,
          activeMsgId,
          (message) => message.voiceTranscripts?.[activeAtt.id]?.status === "completed",
        ).pipe(
          Effect.provide(
            ChatVoiceTranscriptionService.layer.pipe(
              Layer.provide(
                makeProviderInstanceRegistryLayer(({ prompt }) => {
                  prompts.push(prompt);
                  return Effect.succeed(
                    prompts.length === 1
                      ? "Started cancelled voice transcript"
                      : "Active voice transcript",
                  );
                }),
              ),
            ),
          ),
        );

        assert.strictEqual(
          completedActive.voiceTranscripts?.[activeAtt.id]?.transcript,
          "Active voice transcript",
        );
        assert.lengthOf(prompts, 2);
        assert.include(prompts[1]!, "Started cancelled voice transcript");
        assert.include(prompts[1]!, "Later turn context after cancellation");
        const finalMessages = (yield* projections.getThreadRecords(threadId, ["messages"]))
          .messages;
        const startedCancelledMsg = finalMessages.find(
          (candidate) => candidate.id === startedCancelledMsgId,
        );
        const cancelledMsg = finalMessages.find((candidate) => candidate.id === cancelledMsgId);
        assert.strictEqual(
          startedCancelledMsg?.voiceTranscripts?.[startedCancelledAtt.id]?.transcript,
          "Started cancelled voice transcript",
        );
        assert.strictEqual(cancelledMsg?.voiceTranscripts?.[cancelledAtt.id]?.status, "pending");
      }).pipe(Effect.provide(baseLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("marks only audio-capable Antigravity Gemini models as supportsAudioInput", () =>
  Effect.sync(() => {
    assert.isTrue(antigravityModelSupportsAudioInput("gemini-3.8-flash"));
    assert.isTrue(antigravityModelSupportsAudioInput("gemini-pro-agent"));
    assert.isFalse(antigravityModelSupportsAudioInput("gemini-4-carbon"));
    assert.isFalse(antigravityModelSupportsAudioInput("gemini-pro-orchestrator"));
    assert.isFalse(antigravityModelSupportsAudioInput("claude-opus-5-5"));

    const models = buildAntigravityModelsFromSession(
      {
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "gemini-3.8-flash",
            options: [
              { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
              { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
              { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
            ],
          },
        ],
      },
      undefined,
      { supportsAudioInput: true },
    );
    assert.deepStrictEqual(
      models.map((m) => [m.slug, m.supportsAudioInput === true]),
      [
        ["gemini-3.8-flash", true],
        ["gemini-4-carbon", false],
        ["claude-opus-5-5", false],
      ],
    );
  }),
);

it.effect(
  "waits for voice transcription and strips voice attachments before delivering to a non-audio model",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-delivery-" });
      const threadId = ThreadId.make("thread-voice-non-audio");
      const projectId = ProjectId.make("project-voice-non-audio");
      const att = makeVoiceAttachment("thread-voice-non-audio-att", "Voice.wav");
      const audioModelSelection = {
        instanceId,
        model: "gpt-audio-capable",
      };
      const providerRegistry = Option.some({
        getProviders: Effect.succeed([
          {
            instanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: "1.0.0",
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt: "2026-12-22T00:00:00.000Z",
            models: [
              {
                slug: modelSelection.model,
                name: "Non-audio Model",
                isCustom: false,
                capabilities: null,
              },
              {
                slug: audioModelSelection.model,
                name: "Audio Model",
                isCustom: false,
                supportsAudioInput: true,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          },
        ]),
      });

      const layer = makeTestLayer("voice-delivery", baseDir, () =>
        Effect.succeed("Transcribed before non-audio dispatch"),
      );

      yield* Effect.gen(function* () {
        yield* seedProjectAndThread(projectId, threadId, baseDir);
        yield* writeVoiceAttachmentFile(att);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const messageId = MessageId.make("msg-non-audio-voice");

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:non-audio-voice"),
          threadId,
          messageId,
          text: "[Voice](t3-context://v1/file/file_na)",
          attachments: [att],
          context: makeVoiceContext([{ contextId: "file_na", attachment: att }]),
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });

        const initial = (yield* projections.getThreadRecords(threadId, ["messages"])).messages.find(
          (candidate) => candidate.id === messageId,
        )!;
        const resolution = yield* prepareVoiceMessageForDelivery({
          threadId,
          message: initial,
          modelSelections: [modelSelection, audioModelSelection],
          providerRegistry,
          eventSink,
          projectionStore: projections,
        });

        assert.strictEqual(resolution._tag, "ready");
        if (resolution._tag === "ready") {
          assert.isFalse(resolution.nativeAudio);
          assert.strictEqual(resolution.message.text, "Transcribed before non-audio dispatch");
          assert.deepStrictEqual(resolution.message.attachments, []);
          assert.isUndefined(resolution.message.context);
        }

        const carriedTurnItem = (yield* projections.getThreadRecords(threadId, [
          "turnItems",
        ])).turnItems.find(
          (candidate) => candidate.type === "user_message" && candidate.messageId === messageId,
        );
        assert.isDefined(carriedTurnItem);
        if (carriedTurnItem?.type === "user_message") {
          const { voiceTranscripts: _omitted, ...staleCarried } = carriedTurnItem;
          const carriedResolution = yield* prepareCarriedVoiceItemForNonAudioModel({
            threadId,
            item: staleCarried,
            eventSink,
            projectionStore: projections,
          });
          assert.strictEqual(carriedResolution._tag, "ready");
          if (carriedResolution._tag === "ready") {
            assert.strictEqual(
              carriedResolution.item.text,
              "Transcribed before non-audio dispatch",
            );
            assert.deepStrictEqual(carriedResolution.item.attachments, []);
          }
        }
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const failVoiceRun = (threadId: ThreadId, run: OrchestrationV2Run, idPrefix: string) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const rootNodeId = run.rootNodeId!;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`evt:${idPrefix}-error-item`),
          threadId,
          runId: run.id,
          nodeId: rootNodeId,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          type: "turn-item.updated",
          payload: {
            id: TurnItemId.make(`item:${idPrefix}-error`),
            threadId,
            runId: run.id,
            nodeId: rootNodeId,
            providerThreadId: run.providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2,
            type: "error",
            title: "Voice transcription failed",
            failure: {
              class: "provider_error",
              code: VOICE_TRANSCRIPTION_FAILED_ERROR_CODE,
              message: "temporary failure",
              retryable: true,
            },
            status: "failed",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`evt:${idPrefix}-run-failed`),
          threadId,
          runId: run.id,
          nodeId: rootNodeId,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          type: "run.updated",
          payload: { ...run, status: "failed", completedAt: now },
        },
      ],
    });
  });

it.effect(
  "auto-resumes a run failed on voice transcription once retry transcription completes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-resume-" });
      const threadId = ThreadId.make("thread-voice-resume");
      const projectId = ProjectId.make("project-voice-resume");
      const att = makeVoiceAttachment("thread-voice-resume-att", "Voice.wav");
      let attempt = 0;

      const layer = makeTestLayer("voice-resume", baseDir, () => {
        attempt += 1;
        if (attempt === 1) {
          return Effect.fail(
            new ProviderDriverError({
              driver: ProviderDriverKind.make("antigravity"),
              instanceId: antigravityInstanceId,
              detail: "temporary failure",
            }),
          );
        }
        return Effect.succeed("Resumed after retry");
      });

      yield* Effect.gen(function* () {
        yield* seedProjectAndThread(projectId, threadId, baseDir);
        yield* writeVoiceAttachmentFile(att);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const chatVoice = yield* ChatVoiceTranscriptionService.ChatVoiceTranscriptionService;
        const messageId = MessageId.make("msg-voice-resume");

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:voice-resume"),
          threadId,
          messageId,
          text: "[Voice](t3-context://v1/file/file_res)",
          attachments: [att],
          context: makeVoiceContext([{ contextId: "file_res", attachment: att }]),
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });

        yield* waitForVoiceMessage(
          threadId,
          messageId,
          (message) => message.voiceTranscripts?.[att.id]?.status === "failed",
        );

        const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
        const initialRun = runs[0]!;
        yield* failVoiceRun(threadId, initialRun, "voice-resume");

        const continuationWaiter = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (
              event,
            ): event is Extract<OrchestrationV2DomainEvent, { readonly type: "run.created" }> =>
              event.type === "run.created" &&
              event.threadId === threadId &&
              event.payload.manualContinuationOfRunId === initialRun.id,
          ),
          Stream.map((event) => event.payload),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        const retried = yield* chatVoice.retryMessage({ threadId, messageId });
        assert.isTrue(retried.retried);

        const resumedRun = yield* Fiber.join(continuationWaiter);
        assert.isTrue(Option.isSome(resumedRun));
        if (Option.isSome(resumedRun)) {
          assert.strictEqual(resumedRun.value.manualContinuationOfRunId, initialRun.id);
        }
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("re-queues failed voice transcripts when manually resuming a voice-failed run", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-manual-resume-" });
    const threadId = ThreadId.make("thread-voice-manual-resume");
    const projectId = ProjectId.make("project-voice-manual-resume");
    const att = makeVoiceAttachment("thread-voice-manual-resume-att", "Voice.wav");
    let attempt = 0;

    const layer = makeTestLayer("voice-manual-resume", baseDir, () => {
      attempt += 1;
      if (attempt === 1) {
        return Effect.fail(
          new ProviderDriverError({
            driver: ProviderDriverKind.make("antigravity"),
            instanceId: antigravityInstanceId,
            detail: "temporary failure",
          }),
        );
      }
      return Effect.succeed("Transcribed via manual resume");
    });

    yield* Effect.gen(function* () {
      yield* seedProjectAndThread(projectId, threadId, baseDir);
      yield* writeVoiceAttachmentFile(att);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const messageId = MessageId.make("msg-voice-manual-resume");

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:voice-manual-resume"),
        threadId,
        messageId,
        text: "[Voice](t3-context://v1/file/file_mres)",
        attachments: [att],
        context: makeVoiceContext([{ contextId: "file_mres", attachment: att }]),
        dispatchMode: { type: "start_immediately" },
        modelSelection,
        createdBy: "user",
        creationSource: "web",
      });

      yield* waitForVoiceMessage(
        threadId,
        messageId,
        (message) => message.voiceTranscripts?.[att.id]?.status === "failed",
      );

      const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
      const initialRun = runs[0]!;
      yield* failVoiceRun(threadId, initialRun, "voice-mres");

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:voice-manual-resume-continue"),
        threadId,
        messageId: MessageId.make("msg-voice-manual-resume-continue"),
        text: "",
        attachments: [],
        manualContinuationOfRunId: initialRun.id,
        dispatchMode: { type: "start_immediately" },
        modelSelection,
        createdBy: "user",
        creationSource: "web",
      });

      const updated = yield* waitForVoiceMessage(
        threadId,
        messageId,
        (message) => message.voiceTranscripts?.[att.id]?.status === "completed",
      );
      assert.strictEqual(
        updated.voiceTranscripts?.[att.id]?.transcript,
        "Transcribed via manual resume",
      );
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("uses configured voiceTranscriptionModelSelection when transcribing attachments", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-runner-setting-" });
    const att = makeVoiceAttachment("thread-voice-runner-att", "Voice.wav");
    const calls: Array<{
      readonly instanceId: string;
      readonly model: string;
      readonly thoughtLevel: string;
      readonly prompt: string;
    }> = [];
    const secondInstanceId = ProviderInstanceId.make("antigravity-custom");
    const serverConfig = ServerConfig.ServerConfig.of({
      attachmentsDir: `${baseDir}/attachments`,
    } as never);
    yield* fs.makeDirectory(`${baseDir}/attachments`, { recursive: true });
    yield* fs.writeFile(`${baseDir}/attachments/${att.id}.wav`, new Uint8Array([1, 2, 3, 4]));

    const makeInstance = (instanceId: ProviderInstanceId) =>
      ({
        instanceId,
        driverKind: ProviderDriverKind.make("antigravity"),
        enabled: true,
        transcribeVoice: (req: {
          readonly model: string;
          readonly thoughtLevel: string;
          readonly prompt: string;
        }) => {
          calls.push({
            instanceId,
            model: req.model,
            thoughtLevel: req.thoughtLevel,
            prompt: req.prompt,
          });
          return Effect.succeed("Configured transcript");
        },
      }) as never;

    const outcome = yield* transcribeVoiceAttachment({
      attachment: att,
      context: [],
      logContext: {},
      instances: {
        listInstances: Effect.succeed([
          makeInstance(antigravityInstanceId),
          makeInstance(secondInstanceId),
        ]),
      } as never,
      config: serverConfig,
      fileSystem: fs,
      hostEnv: {},
      serverSettings: Option.some({
        getSettings: Effect.succeed({
          ...DEFAULT_SERVER_SETTINGS,
          voiceTranscriptionModelSelection: {
            instanceId: secondInstanceId,
            model: "gemini-4-neon",
            options: [{ id: "thinking_level", value: "low" }],
          },
        }),
      }),
    });

    assert.deepStrictEqual(outcome, { status: "completed", transcript: "Configured transcript" });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0]?.instanceId, secondInstanceId);
    assert.strictEqual(calls[0]?.model, "gemini-4-neon");
    assert.strictEqual(calls[0]?.thoughtLevel, "low");
    assert.isTrue(calls[0]?.prompt.includes(NO_VOICE_DETECTED_TRANSCRIPT));

    calls.length = 0;
    const silentAtt = makeVoiceAttachment("thread-voice-runner-silent", "Voice.wav");
    yield* fs.writeFile(
      `${baseDir}/attachments/${silentAtt.id}.wav`,
      encodeSpeechWav(new Float32Array(1_600)),
    );
    const silentOutcome = yield* transcribeVoiceAttachment({
      attachment: silentAtt,
      context: [],
      logContext: {},
      instances: {
        listInstances: Effect.succeed([makeInstance(antigravityInstanceId)]),
      } as never,
      config: serverConfig,
      fileSystem: fs,
      hostEnv: {},
    });
    assert.deepStrictEqual(silentOutcome, {
      status: "completed",
      transcript: NO_VOICE_DETECTED_TRANSCRIPT,
    });
    assert.deepStrictEqual(calls, []);

    calls.length = 0;
    const unavailableOutcome = yield* transcribeVoiceAttachment({
      attachment: att,
      context: [],
      logContext: {},
      instances: {
        listInstances: Effect.succeed([makeInstance(antigravityInstanceId)]),
      } as never,
      config: serverConfig,
      fileSystem: fs,
      hostEnv: {},
      serverSettings: Option.some({
        getSettings: Effect.succeed({
          ...DEFAULT_SERVER_SETTINGS,
          voiceTranscriptionModelSelection: {
            instanceId: secondInstanceId,
            model: "gemini-4-neon",
            options: [{ id: "thinking_level", value: "low" }],
          },
        }),
      }),
    });

    assert.strictEqual(unavailableOutcome.status, "failed");
    assert.deepStrictEqual(calls, []);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "blocks non-audio delivery of split live voice follow-ups when an earlier preliminary clip fails transcription",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-early-fail-" });
      const threadId = ThreadId.make("thread-voice-early-fail");
      const projectId = ProjectId.make("project-voice-early-fail");
      const prelimFailWav = encodeSpeechWav(new Float32Array(1_800).fill(0.1));
      const finalOkWav = encodeSpeechWav(new Float32Array(2_000).fill(0.1));
      const prelimFailAtt: ChatFileAttachment = {
        ...makeVoiceAttachment("thread-voice-early-fail-p1", "Voice.wav"),
        sizeBytes: prelimFailWav.byteLength,
      };
      const finalAudioAtt = makeVoiceAttachment("thread-voice-early-fail-f1", "Voice.wav");
      const prelimOkAtt = makeVoiceAttachment("thread-voice-early-fail-p2", "Voice.wav");
      const finalOkAtt: ChatFileAttachment = {
        ...makeVoiceAttachment("thread-voice-early-fail-f2", "Voice.wav"),
        sizeBytes: finalOkWav.byteLength,
      };
      const providerRegistry = Option.some({
        getProviders: Effect.succeed([
          {
            instanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: "1.0.0",
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt: "2026-12-22T00:00:00.000Z",
            models: [
              {
                slug: modelSelection.model,
                name: "Non-audio Model",
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          },
        ]),
      });

      const layer = makeTestLayer("voice-early-fail", baseDir, ({ audioBytes }) => {
        if (audioBytes.byteLength === prelimFailWav.byteLength) {
          return Effect.fail(
            new ProviderDriverError({
              driver: ProviderDriverKind.make("antigravity"),
              instanceId: antigravityInstanceId,
              detail: "preliminary transcription error",
            }),
          );
        }
        return Effect.succeed(
          audioBytes.byteLength === finalOkWav.byteLength
            ? `Transcript for ${finalOkAtt.id}`
            : "Transcript for earlier clip",
        );
      });

      yield* Effect.gen(function* () {
        yield* seedProjectAndThread(projectId, threadId, baseDir);
        const config = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        const writeCustomWav = (attachment: ChatFileAttachment, bytes: Uint8Array) =>
          Effect.gen(function* () {
            const filePath = resolveAttachmentPath({
              attachmentsDir: config.attachmentsDir,
              attachment,
            })!;
            yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
            yield* fs.writeFile(filePath, bytes);
          });
        yield* writeCustomWav(prelimFailAtt, prelimFailWav);
        yield* writeVoiceAttachmentFile(finalAudioAtt);
        yield* writeVoiceAttachmentFile(prelimOkAtt);
        yield* writeCustomWav(finalOkAtt, finalOkWav);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;

        const prelimFailId = MessageId.make("msg-lv-prelim-fail");
        const finalAudioId = MessageId.make("msg-lv-final-audio");
        const finalTextOnlyId = MessageId.make("msg-lv-final-text");
        const prelimOkId = MessageId.make("msg-lv-prelim-ok");
        const finalOkId = MessageId.make("msg-lv-final-ok");

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:lv-prelim-fail"),
          threadId,
          messageId: prelimFailId,
          text: "",
          attachments: [prelimFailAtt],
          context: {
            version: 1,
            records: [
              createLiveVoiceContextRecord({ chunkRole: "preliminary", utteranceId: "lv_u-1" }),
            ],
          },
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });

        const initialRun = (yield* projections.getThreadRecords(threadId, ["runs"])).runs[0]!;

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:lv-final-audio"),
          threadId,
          messageId: finalAudioId,
          text: "",
          attachments: [finalAudioAtt],
          context: {
            version: 1,
            records: [createLiveVoiceContextRecord({ chunkRole: "final", utteranceId: "lv_u-1" })],
          },
          dispatchMode: { type: "steer_active", targetRunId: initialRun.id },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:lv-final-text"),
          threadId,
          messageId: finalTextOnlyId,
          text: LIVE_VOICE_FINALIZE_ONLY_TEXT,
          attachments: [],
          context: {
            version: 1,
            records: [createLiveVoiceContextRecord({ chunkRole: "final", utteranceId: "lv_u-1" })],
          },
          dispatchMode: { type: "steer_active", targetRunId: initialRun.id },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:lv-prelim-ok"),
          threadId,
          messageId: prelimOkId,
          text: "",
          attachments: [prelimOkAtt],
          context: {
            version: 1,
            records: [
              createLiveVoiceContextRecord({ chunkRole: "preliminary", utteranceId: "lv_u-2" }),
            ],
          },
          dispatchMode: { type: "queue_after_active" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:lv-final-ok"),
          threadId,
          messageId: finalOkId,
          text: "",
          attachments: [finalOkAtt],
          context: {
            version: 1,
            records: [createLiveVoiceContextRecord({ chunkRole: "final", utteranceId: "lv_u-2" })],
          },
          dispatchMode: { type: "queue_after_active" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });

        const { messages, turnItems } = yield* projections.getThreadRecords(threadId, [
          "messages",
          "turnItems",
        ]);
        const finalAudioMsg = messages.find((candidate) => candidate.id === finalAudioId)!;
        const finalTextMsg = messages.find((candidate) => candidate.id === finalTextOnlyId)!;
        const finalOkMsg = messages.find((candidate) => candidate.id === finalOkId)!;

        const audioResolution = yield* prepareVoiceMessageForDelivery({
          threadId,
          message: finalAudioMsg,
          modelSelections: [modelSelection],
          providerRegistry,
          eventSink,
          projectionStore: projections,
        });
        assert.strictEqual(audioResolution._tag, "failed");
        if (audioResolution._tag === "failed") {
          assert.isTrue(audioResolution.error.includes("preliminary transcription error"));
        }

        const textOnlyResolution = yield* prepareVoiceMessageForDelivery({
          threadId,
          message: finalTextMsg,
          modelSelections: [modelSelection],
          providerRegistry,
          eventSink,
          projectionStore: projections,
        });
        assert.strictEqual(textOnlyResolution._tag, "failed");

        const baseUserItem = turnItems.find(
          (candidate) => candidate.type === "user_message" && candidate.messageId === prelimFailId,
        );
        assert.isDefined(baseUserItem);
        if (baseUserItem?.type === "user_message") {
          const carriedResolution = yield* prepareCarriedVoiceItemForNonAudioModel({
            threadId,
            item: {
              ...baseUserItem,
              messageId: finalTextOnlyId,
              text: finalTextMsg.text,
              attachments: [],
              context: finalTextMsg.context,
              voiceTranscripts: undefined,
            },
            eventSink,
            projectionStore: projections,
          });
          assert.strictEqual(carriedResolution._tag, "failed");
        }

        const okResolution = yield* prepareVoiceMessageForDelivery({
          threadId,
          message: finalOkMsg,
          modelSelections: [modelSelection],
          providerRegistry,
          eventSink,
          projectionStore: projections,
        });
        assert.strictEqual(okResolution._tag, "ready");
        if (okResolution._tag === "ready") {
          assert.strictEqual(okResolution.message.text, `Transcript for ${finalOkAtt.id}`);
        }
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
