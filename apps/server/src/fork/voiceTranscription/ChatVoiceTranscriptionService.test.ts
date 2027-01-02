import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  type RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  VOICE_TRANSCRIPTION_FAILED_ERROR_CODE,
  VOICE_TRANSCRIPTION_PENDING_MARKER,
} from "@t3tools/contracts/fork/voiceTranscription";
import { voiceFastMessageIdOf, voiceFastThreadIdOf } from "@t3tools/contracts/fork/voiceDuplex";
import type { ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import type {
  ComposerContextId,
  OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import type {
  OrchestrationV2Command,
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { renderVoiceMessageText } from "@t3tools/shared/fork/voiceTranscription";
import {
  createLiveVoiceContextRecord,
  LIVE_VOICE_FINALIZE_ONLY_TEXT,
} from "@t3tools/shared/fork/liveVoicePrompt";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadForkService from "../../orchestration-v2/ThreadForkService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { makeProviderSession, makeProviderThread } from "../../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import { buildAntigravityModelsFromSession } from "../../provider/AntigravityProvider.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ProviderEventIngestor from "../../orchestration-v2/ProviderEventIngestor.ts";
import * as TurnItemPositionStore from "../../orchestration-v2/TurnItemPositionStore.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as ChatVoiceTranscriptCommands from "./ChatVoiceTranscriptCommands.ts";
import { antigravityModelSupportsAudioInput } from "@t3tools/shared/fork/voiceTranscription";
import {
  VOICE_TRANSCRIPTION_MAX_RETRIES,
  VOICE_TRANSCRIPTION_RETRY_DELAY,
} from "./voiceTranscriptionRunner.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as TreeChatService from "../treeChat/TreeChatService.ts";
import * as ChatVoiceTranscriptionService from "./ChatVoiceTranscriptionService.ts";
import { antigravityInstanceId, voiceProvidersLayer } from "./testFixture.ts";
import {
  prepareVoiceMessageForDelivery,
  prepareVoiceMessageForStart,
} from "./VoiceTurnDelivery.ts";

const instanceId = ProviderInstanceId.make("codex");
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

function makeBaseLayer(name: string, baseDir: string) {
  const layerDatabase = SqlitePersistence.layerMemory;
  const serverConfigLayer = ServerConfig.layerTest(baseDir, baseDir);
  const harnessLayer = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  const layerCore = Layer.mergeAll(
    serverConfigLayer,
    DocumentText.layer,
    McpProviderSessions.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
    EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
    CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase)),
    ThreadForkService.layer,
    harnessLayer,
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, layerDatabase)));
  return TreeChatService.layer.pipe(Layer.provideMerge(layerCore));
}

function makeTestLayer(
  name: string,
  baseDir: string,
  transcribeVoice: NonNullable<ProviderInstance["transcribeVoice"]>,
) {
  return ChatVoiceTranscriptionService.layer.pipe(
    Layer.provideMerge(makeBaseLayer(name, baseDir)),
    Layer.provide(voiceProvidersLayer([{ transcribeVoice }])),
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

const advanceFailedTranscriptionAttempts = Effect.fn(
  "voiceTranscriptionTest.advanceFailedAttempts",
)(function* (attempts: Queue.Queue<number>) {
  yield* Queue.take(attempts);
  for (let retry = 0; retry < VOICE_TRANSCRIPTION_MAX_RETRIES; retry += 1) {
    yield* TestClock.adjust(VOICE_TRANSCRIPTION_RETRY_DELAY);
    yield* Queue.take(attempts);
  }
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

        // A fast voice agent's new session is sent its earlier recordings again.
        const againId = MessageId.make("msg-voice-again");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:voice-again"),
          threadId,
          messageId: againId,
          text: "",
          attachments: [att1],
          dispatchMode: { type: "queue_after_active" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });
        yield* waitForVoiceMessage(
          threadId,
          againId,
          (message) => message.voiceTranscripts?.[att1.id]?.transcript === "First voice message",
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

it.effect("keeps transcribing other threads while one recording is stuck", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-stuck-" });
    const stuck = yield* Deferred.make<void>();
    let calls = 0;
    const layer = makeTestLayer("voice-stuck", baseDir, () => {
      calls += 1;
      return calls === 1
        ? Deferred.succeed(stuck, undefined).pipe(Effect.andThen(Effect.never))
        : Effect.succeed("Not blocked");
    });

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const send = Effect.fn("voiceTranscriptionTest.send")(function* (name: string) {
        const threadId = ThreadId.make(name);
        const messageId = MessageId.make(`msg-${name}`);
        const attachment = makeVoiceAttachment(`${name}-att`, "Voice.wav");
        yield* seedProjectAndThread(ProjectId.make(`project-${name}`), threadId, baseDir);
        yield* writeVoiceAttachmentFile(attachment);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`cmd:${name}`),
          threadId,
          messageId,
          text: "",
          attachments: [attachment],
          dispatchMode: { type: "queue_after_active" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });
        return { threadId, messageId, attachmentId: attachment.id };
      });

      yield* send("thread-voice-stuck");
      yield* Deferred.await(stuck);
      const other = yield* send("thread-voice-free");
      const message = yield* waitForVoiceMessage(
        other.threadId,
        other.messageId,
        (candidate) => candidate.voiceTranscripts?.[other.attachmentId]?.status === "completed",
      );
      assert.strictEqual(message.voiceTranscripts?.[other.attachmentId]?.transcript, "Not blocked");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "marks failed transcriptions, supports retry, and preserves completed transcripts on queued edits",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-retry-" });
      const attempts = yield* Queue.unbounded<number>();
      let attempt = 0;

      const layer = makeTestLayer("voice-retry", baseDir, () => {
        attempt += 1;
        const current = attempt;
        return Queue.offer(attempts, current).pipe(
          Effect.andThen(
            current <= VOICE_TRANSCRIPTION_MAX_RETRIES + 1
              ? Effect.fail(
                  new ProviderDriverError({
                    driver: ProviderDriverKind.make("antigravity"),
                    instanceId: antigravityInstanceId,
                    detail: "Temporary provider failure",
                  }),
                )
              : Effect.succeed("Recovered transcript"),
          ),
        );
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

        yield* advanceFailedTranscriptionAttempts(attempts);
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
              voiceProvidersLayer([
                { transcribeVoice: () => Effect.succeed("Recovered after restart") },
              ]),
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
                voiceProvidersLayer([
                  {
                    transcribeVoice: ({ prompt }) => {
                      prompts.push(prompt);
                      return Effect.succeed(
                        prompts.length === 1
                          ? "Started cancelled voice transcript"
                          : "Active voice transcript",
                      );
                    },
                  },
                ]),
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
        Effect.succeed("/compact spoken before non-audio dispatch"),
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
          assert.strictEqual(
            resolution.message.text,
            "\u2060/\u2060compact spoken before non-audio dispatch",
          );
          assert.deepStrictEqual(resolution.message.attachments, []);
          assert.isUndefined(resolution.message.context);
        }
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("stops for a turn that ends, even when its event stream is broken", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-steer-ended-" });
    const threadId = ThreadId.make("thread-voice-steer-ended");
    const messageId = MessageId.make("msg-voice-steer-ended");
    const att = makeVoiceAttachment("thread-voice-steer-ended-att");
    const layer = makeTestLayer("voice-steer-ended", baseDir, () => Effect.never);

    yield* Effect.gen(function* () {
      yield* seedProjectAndThread(ProjectId.make("project-voice-steer-ended"), threadId, baseDir);
      yield* writeVoiceAttachmentFile(att);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:voice-steer-ended"),
        threadId,
        messageId,
        text: "",
        attachments: [att],
        dispatchMode: { type: "start_immediately" },
        modelSelection,
        createdBy: "user",
        creationSource: "web",
      });
      const { messages } = yield* projections.getThreadRecords(threadId, ["messages"]);
      const message = messages.find((candidate) => candidate.id === messageId)!;

      const active = yield* Ref.make(true);
      const waiting = yield* Deferred.make<void>();
      const delivery = yield* prepareVoiceMessageForDelivery({
        threadId,
        message,
        modelSelections: [modelSelection],
        providerRegistry: Option.some({ getProviders: Effect.succeed([]) }),
        eventSink,
        projectionStore: projections,
        isActive: Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Ref.get(active))),
      }).pipe(Effect.forkChild);
      yield* Deferred.await(waiting);
      yield* Ref.set(active, false);
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("evt:voice-steer-ended"),
            threadId,
            occurredAt: now,
            type: "provider-turn.updated",
            payload: {
              id: ProviderTurnId.make("provider-turn:voice-steer-ended"),
              providerThreadId: ProviderThreadId.make("provider-thread:voice-steer-ended"),
              nodeId: NodeId.make("node:voice-steer-ended"),
              runAttemptId: null,
              nativeTurnRef: null,
              ordinal: 1,
              status: "completed",
              startedAt: now,
              completedAt: now,
            },
          },
        ],
      });

      assert.strictEqual((yield* Fiber.join(delivery))._tag, "cancelled");

      const unread = yield* Deferred.make<void>();
      const input = {
        threadId,
        modelSelections: [modelSelection],
        providerRegistry: Option.some({ getProviders: Effect.succeed([]) }),
        eventSink: {
          ...eventSink,
          stream: () =>
            Stream.fromEffect(
              Deferred.succeed(unread, undefined).pipe(
                Effect.andThen(
                  Effect.fail(new EventSink.EventSinkStreamError({ cause: "unreadable event" })),
                ),
              ),
            ),
        },
        projectionStore: projections,
        isActive: Ref.get(active),
      };
      yield* Ref.set(active, true);
      const unstreamed = yield* prepareVoiceMessageForDelivery({ ...input, message }).pipe(
        Effect.forkChild,
      );
      yield* Deferred.await(unread);
      yield* Ref.set(active, false);
      yield* TestClock.adjust("2 seconds");
      assert.strictEqual(unstreamed.pollUnsafe()?._tag, "Success");
      assert.strictEqual((yield* Fiber.join(unstreamed))._tag, "cancelled");

      const failedAt = yield* DateTime.now;
      const failedTranscripts = {
        [att.id]: {
          status: "failed" as const,
          error: "quota exceeded",
          updatedAt: DateTime.formatIso(failedAt),
        },
      };
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("evt:voice-steer-ended-failed"),
            threadId,
            occurredAt: failedAt,
            type: "message.updated",
            payload: { ...message, voiceTranscripts: failedTranscripts },
          },
        ],
      });
      yield* TestClock.adjust("1 second");
      const textMessage = {
        ...message,
        id: MessageId.make("msg-voice-steer-ended-text"),
        text: "continue",
        attachments: [],
      };
      const start = yield* prepareVoiceMessageForStart({
        ...input,
        message: textMessage,
        earlierRunIds: [message.runId!],
        resumedAt: yield* DateTime.now,
      });
      assert.strictEqual(start._tag, "cancelled");
      const stored = yield* projections.getMessagesById(threadId, [messageId]);
      assert.deepStrictEqual(stored.get(messageId)?.voiceTranscripts, failedTranscripts);

      yield* Ref.set(active, true);
      let cancelledDuringSnapshotRead = false;
      const startCancelledBeforeWrite = yield* prepareVoiceMessageForStart({
        ...input,
        eventSink,
        projectionStore: {
          ...projections,
          getMessagesById: (requestedThreadId, ids) =>
            projections.getMessagesById(requestedThreadId, ids).pipe(
              Effect.tap(() =>
                cancelledDuringSnapshotRead
                  ? Effect.void
                  : Effect.sync(() => {
                      cancelledDuringSnapshotRead = true;
                    }).pipe(Effect.andThen(Ref.set(active, false))),
              ),
            ),
        },
        message: textMessage,
        earlierRunIds: [message.runId!],
        resumedAt: yield* DateTime.now,
      });
      assert.strictEqual(startCancelledBeforeWrite._tag, "cancelled");
      assert.deepStrictEqual(
        (yield* projections.getMessagesById(threadId, [messageId])).get(messageId)
          ?.voiceTranscripts,
        failedTranscripts,
      );

      const completedAt = yield* DateTime.now;
      const completedTranscripts = {
        [att.id]: {
          status: "completed" as const,
          transcript: "Already transcribed",
          updatedAt: DateTime.formatIso(completedAt),
        },
      };
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("evt:voice-steer-ended-completed"),
            threadId,
            occurredAt: completedAt,
            type: "message.updated",
            payload: { ...message, voiceTranscripts: completedTranscripts },
          },
        ],
      });
      yield* Ref.set(active, true);
      const startCancelledDuringLastRead = yield* prepareVoiceMessageForStart({
        ...input,
        eventSink,
        projectionStore: {
          ...projections,
          getThreadRecords: ((requestedThreadId, tables, filter) =>
            projections
              .getThreadRecords(requestedThreadId, tables, filter)
              .pipe(
                Effect.tap(() =>
                  filter?.messageIds?.includes(messageId) ? Ref.set(active, false) : Effect.void,
                ),
              )) as typeof projections.getThreadRecords,
        },
        message: textMessage,
        earlierRunIds: [message.runId!],
        resumedAt: undefined,
      });
      assert.strictEqual(startCancelledDuringLastRead._tag, "cancelled");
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
      const attempts = yield* Queue.unbounded<number>();
      let attempt = 0;

      const layer = makeTestLayer("voice-resume", baseDir, () => {
        attempt += 1;
        const current = attempt;
        return Queue.offer(attempts, current).pipe(
          Effect.andThen(
            current <= VOICE_TRANSCRIPTION_MAX_RETRIES + 1
              ? Effect.fail(
                  new ProviderDriverError({
                    driver: ProviderDriverKind.make("antigravity"),
                    instanceId: antigravityInstanceId,
                    detail: "temporary failure",
                  }),
                )
              : Effect.succeed("Resumed after retry"),
          ),
        );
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

        yield* advanceFailedTranscriptionAttempts(attempts);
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
    const attempts = yield* Queue.unbounded<number>();
    let attempt = 0;

    const layer = makeTestLayer("voice-manual-resume", baseDir, () => {
      attempt += 1;
      const current = attempt;
      return Queue.offer(attempts, current).pipe(
        Effect.andThen(
          current <= VOICE_TRANSCRIPTION_MAX_RETRIES + 1
            ? Effect.fail(
                new ProviderDriverError({
                  driver: ProviderDriverKind.make("antigravity"),
                  instanceId: antigravityInstanceId,
                  detail: "temporary failure",
                }),
              )
            : Effect.succeed("Transcribed via manual resume"),
        ),
      );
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

      yield* advanceFailedTranscriptionAttempts(attempts);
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

it.effect(
  "holds the rest of a split live voice utterance until its earlier part is transcribed",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-split-" });
      const threadId = ThreadId.make("thread-voice-split");
      const att = makeVoiceAttachment("thread-voice-split-att", "Voice.wav");
      const earlierId = MessageId.make("msg-voice-split-earlier");
      const finalId = MessageId.make("msg-voice-split-final");
      const attempts = yield* Queue.unbounded<number>();
      let attempt = 0;
      const failedAttemptsPerRound = VOICE_TRANSCRIPTION_MAX_RETRIES + 1;

      const layer = makeTestLayer("voice-split", baseDir, () => {
        attempt += 1;
        const current = attempt;
        return Queue.offer(attempts, current).pipe(
          Effect.andThen(
            current <= failedAttemptsPerRound * 2
              ? Effect.fail(
                  new ProviderDriverError({
                    driver: ProviderDriverKind.make("antigravity"),
                    instanceId: antigravityInstanceId,
                    detail: "temporary failure",
                  }),
                )
              : Effect.succeed("The first half"),
          ),
        );
      });

      yield* Effect.gen(function* () {
        yield* seedProjectAndThread(ProjectId.make("project-voice-split"), threadId, baseDir);
        yield* writeVoiceAttachmentFile(att);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const chatVoice = yield* ChatVoiceTranscriptionService.ChatVoiceTranscriptionService;

        const send = (
          messageId: MessageId,
          input: Pick<
            Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
            "text" | "attachments" | "context" | "manualContinuationOfRunId"
          >,
        ) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`cmd:${messageId}`),
            threadId,
            messageId,
            ...input,
            dispatchMode: { type: "start_immediately" },
            modelSelection,
            createdBy: "user",
            creationSource: "web",
          });
        const failLatestRun = (idPrefix: string) =>
          Effect.gen(function* () {
            const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
            const latest = runs.toSorted((a, b) => b.ordinal - a.ordinal)[0]!;
            yield* failVoiceRun(threadId, latest, idPrefix);
            return latest;
          });
        const prepareFinal = Effect.gen(function* () {
          const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
            messageIds: [finalId],
          });
          return yield* prepareVoiceMessageForDelivery({
            threadId,
            message: messages[0]!,
            modelSelections: [modelSelection],
            providerRegistry: Option.some({ getProviders: Effect.succeed([]) }),
            eventSink,
            projectionStore: projections,
          });
        });

        yield* send(earlierId, {
          text: "",
          attachments: [att],
          context: {
            version: 1,
            records: [
              createLiveVoiceContextRecord({ chunkRole: "preliminary", utteranceId: "lv-1" }),
            ],
          },
        });
        yield* advanceFailedTranscriptionAttempts(attempts);
        yield* waitForVoiceMessage(
          threadId,
          earlierId,
          (message) => message.voiceTranscripts?.[att.id]?.status === "failed",
        );
        yield* failLatestRun("voice-split-earlier");

        yield* send(finalId, {
          text: LIVE_VOICE_FINALIZE_ONLY_TEXT,
          attachments: [],
          context: {
            version: 1,
            records: [
              createLiveVoiceContextRecord({
                chunkRole: "final",
                utteranceId: "lv-1",
                precedingMessageIds: [earlierId],
              }),
            ],
          },
        });
        const blocked = yield* prepareFinal;
        assert.strictEqual(blocked._tag, "failed");
        if (blocked._tag === "failed") {
          assert.include(blocked.error, "An earlier part of this voice message");
        }
        const blockedRun = yield* failLatestRun("voice-split-final");

        yield* send(MessageId.make("msg-voice-split-continue"), {
          text: "",
          attachments: [],
          manualContinuationOfRunId: blockedRun.id,
        });
        yield* advanceFailedTranscriptionAttempts(attempts);
        assert.strictEqual((yield* prepareFinal)._tag, "failed");
        assert.strictEqual(attempt, failedAttemptsPerRound * 2);
        const continuedRun = yield* failLatestRun("voice-split-continue");

        const resumed = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.created" &&
              event.payload.manualContinuationOfRunId === continuedRun.id,
          ),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* chatVoice.retryMessage({ threadId, messageId: earlierId });
        assert.isTrue(Option.isSome(yield* Fiber.join(resumed)));
        const delivered = yield* prepareFinal;
        assert.strictEqual(delivered._tag, "ready");
        if (delivered._tag === "ready") {
          assert.strictEqual(
            delivered.message.text,
            `The first half\n\n${LIVE_VOICE_FINALIZE_ONLY_TEXT}`,
          );
        }
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "preserves steering delivery status and completed transcripts across concurrent commits",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-steer-race-" });
      const threadId = ThreadId.make("thread-voice-steer-race");
      const projectId = ProjectId.make("project-voice-steer-race");
      const baseLayer = makeBaseLayer("voice-steer-race", baseDir);
      const layer = ProviderEventIngestor.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            TurnItemPositionStore.layer,
            ProviderInstanceRegistry.layerEmpty,
            GitVcsDriver.layer,
          ),
        ),
        Layer.provideMerge(baseLayer),
      );

      yield* Effect.gen(function* () {
        yield* seedProjectAndThread(projectId, threadId, baseDir);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:voice-steer-race:start"),
          threadId,
          messageId: MessageId.make("msg-voice-steer-race-start"),
          text: "Start turn",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });

        const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
        const activeRun = runs[0]!;
        assert.isNotNull(activeRun.rootNodeId);
        const providerSessionId = ProviderSessionId.make("provider-session:voice-steer-race");
        const driver = ProviderDriverKind.make("codex");

        const seedPendingSteerVoice = Effect.fn("voiceSteerRace.seedPendingSteerVoice")(function* (
          suffix: string,
        ) {
          const messageId = MessageId.make(`msg-voice-steer-race-${suffix}`);
          const att = makeVoiceAttachment(`att-voice-steer-race-${suffix}`);
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          const pendingVoiceTranscripts = {
            [att.id]: { status: "pending" as const, updatedAt: nowIso },
          };
          yield* eventSink.write({
            events: [
              {
                id: EventId.make(`evt:voice-steer-race:msg:${suffix}`),
                type: "message.updated",
                threadId,
                runId: activeRun.id,
                nodeId: activeRun.rootNodeId!,
                providerInstanceId: instanceId,
                occurredAt: now,
                payload: {
                  createdBy: "user",
                  creationSource: "web",
                  id: messageId,
                  threadId,
                  runId: activeRun.id,
                  nodeId: activeRun.rootNodeId!,
                  role: "user",
                  text: "",
                  attachments: [att],
                  voiceTranscripts: pendingVoiceTranscripts,
                  streaming: false,
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make(`evt:voice-steer-race:item:${suffix}`),
                type: "turn-item.updated",
                threadId,
                runId: activeRun.id,
                nodeId: activeRun.rootNodeId!,
                providerInstanceId: instanceId,
                occurredAt: now,
                payload: {
                  createdBy: "user",
                  creationSource: "web",
                  id: IdAllocator.derive.userTurnItem({ messageId }),
                  threadId,
                  runId: activeRun.id,
                  nodeId: activeRun.rootNodeId!,
                  providerThreadId: activeRun.providerThreadId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 200,
                  status: "pending",
                  title: null,
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                  type: "user_message",
                  messageId,
                  inputIntent: "steer",
                  text: "",
                  attachments: [att],
                  voiceTranscripts: pendingVoiceTranscripts,
                },
              },
            ],
          });
          return { messageId, att, attempt: nowIso };
        });

        {
          const { messageId, att, attempt } = yield* seedPendingSteerVoice("transcript-second");
          const planned: Array<OrchestrationV2DomainEvent> = [];
          let eventCounter = 0;
          yield* ChatVoiceTranscriptCommands.dispatchChatVoiceTranscriptCommand({
            command: {
              type: "thread.voice-transcript.apply",
              commandId: CommandId.make("cmd:voice-steer-race:apply-1"),
              threadId,
              messageId,
              attachmentId: att.id,
              attempt,
              outcome: { status: "completed", transcript: "Delivered steer transcript" },
            },
            projectionStore: projections,
            emit: (event) =>
              Effect.sync(() => {
                eventCounter += 1;
                planned.push({
                  ...event,
                  id: EventId.make(`evt:voice-steer-race:planned:${eventCounter}`),
                });
              }),
            onProjectionError: (cause) =>
              new Orchestrator.OrchestratorProjectionError({ threadId, cause }),
          });

          const steerStored = yield* ingestor.ingestNormalized({
            providerSessionId,
            providerInstanceId: instanceId,
            threadId,
            runId: activeRun.id,
            nodeId: activeRun.rootNodeId!,
            event: {
              type: "steer.updated",
              driver,
              threadId,
              runId: activeRun.id,
              messageId,
              status: "completed",
              atPromptStart: true,
            },
          });
          const deliveredOrdinal =
            steerStored[0]?.event.type === "turn-item.updated"
              ? steerStored[0].event.payload.ordinal
              : undefined;
          assert.isDefined(deliveredOrdinal);

          yield* eventSink.commitCommand({
            commandId: CommandId.make("cmd:voice-steer-race:apply-1"),
            threadId,
            commandType: "thread.voice-transcript.apply",
            acceptedAt: yield* DateTime.now,
            events: planned,
            effects: [],
          });

          const item = yield* projections.getTurnItem({
            threadId,
            itemId: IdAllocator.derive.userTurnItem({ messageId }),
          });
          assert(item?.type === "user_message");
          assert.strictEqual(item.status, "completed");
          assert.isNotNull(item.completedAt);
          assert.strictEqual(item.ordinal, deliveredOrdinal);
          assert.strictEqual(item.voiceTranscripts?.[att.id]?.status, "completed");
          assert.strictEqual(
            item.voiceTranscripts?.[att.id]?.transcript,
            "Delivered steer transcript",
          );
        }

        {
          const { messageId, att, attempt } = yield* seedPendingSteerVoice("steer-second");
          const steerEvents = yield* ingestor.normalize({
            providerSessionId,
            providerInstanceId: instanceId,
            threadId,
            runId: activeRun.id,
            nodeId: activeRun.rootNodeId!,
            event: {
              type: "steer.updated",
              driver,
              threadId,
              runId: activeRun.id,
              messageId,
              status: "completed",
              atPromptStart: true,
            },
          });
          assert.strictEqual(steerEvents.length, 1);

          yield* orchestrator.dispatch({
            type: "thread.voice-transcript.apply",
            commandId: CommandId.make("cmd:voice-steer-race:apply-2"),
            threadId,
            messageId,
            attachmentId: att.id,
            attempt,
            outcome: { status: "completed", transcript: "Completed before steer commit" },
          });

          yield* eventSink.write({
            moveTurnItemToEnd: IdAllocator.derive.userTurnItem({ messageId }),
            events: steerEvents,
          });

          const item = yield* projections.getTurnItem({
            threadId,
            itemId: IdAllocator.derive.userTurnItem({ messageId }),
          });
          assert(item?.type === "user_message");
          assert.strictEqual(item.status, "completed");
          assert.isNotNull(item.completedAt);
          assert.strictEqual(item.voiceTranscripts?.[att.id]?.status, "completed");
          assert.strictEqual(
            item.voiceTranscripts?.[att.id]?.transcript,
            "Completed before steer commit",
          );
        }
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const audioModelSelection = {
  instanceId: antigravityInstanceId,
  model: "gemini-3.8-flash",
};

function makeRecordingAdapter(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly startedTurns: Queue.Queue<ProviderAdapter.ProviderAdapterTurnInput>;
  readonly onStartTurn: (
    turn: ProviderAdapter.ProviderAdapterTurnInput,
    driver: ProviderDriverKind,
    events: Queue.Queue<ProviderAdapter.ProviderAdapterEvent>,
  ) => Effect.Effect<void>;
  readonly injectHistory?: NonNullable<
    ProviderAdapter.ProviderAdapterSessionRuntime["injectHistory"]
  >;
  readonly onOpenSession?: () => Effect.Effect<void>;
}): ProviderAdapter.ProviderAdapter["Service"] {
  const {
    instanceId: adapterInstanceId,
    driver,
    startedTurns,
    onStartTurn,
    injectHistory,
    onOpenSession,
  } = input;
  return {
    instanceId: adapterInstanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: Effect.fn("voiceTestAdapter.openSession")(function* (session) {
      if (onOpenSession !== undefined) yield* onOpenSession();
      const now = yield* DateTime.now;
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
      const makeThread = (threadId: ThreadId, existing?: OrchestrationV2ProviderThread) =>
        makeProviderThread(
          threadId,
          existing?.id ?? ProviderThreadId.make(`provider-thread:${adapterInstanceId}:${threadId}`),
          now,
          {
            driver,
            providerInstanceId: adapterInstanceId,
            providerSessionId: session.providerSessionId,
            nativeThreadRef: {
              driver,
              nativeId: `native:${adapterInstanceId}:${threadId}`,
              strength: "strong",
            },
          },
        );
      const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
        instanceId: adapterInstanceId,
        providerSessionId: session.providerSessionId,
        driver,
        providerSession: makeProviderSession(session.providerSessionId, now, {
          driver,
          providerInstanceId: adapterInstanceId,
        }),
        events: Stream.fromQueue(events),
        ensureThread: (req: ProviderAdapter.ProviderAdapterEnsureThreadInput) =>
          Effect.succeed(makeThread(req.threadId, req.existingProviderThread)),
        resumeThread: (req: { readonly providerThread: OrchestrationV2ProviderThread }) =>
          Effect.succeed(req.providerThread),
        unloadThread: () => Effect.void,
        ...(injectHistory === undefined ? {} : { injectHistory }),
        startTurn: Effect.fn("voiceTestAdapter.startTurn")(function* (
          turn: ProviderAdapter.ProviderAdapterTurnInput,
        ) {
          if (turn.onPromptOffer !== undefined) yield* turn.onPromptOffer;
          yield* Queue.offer(startedTurns, turn);
          yield* onStartTurn(turn, driver, events);
        }),
        interruptTurn: () => Effect.void,
        steerTurn: () => Effect.void,
        respondToRuntimeRequest: () => Effect.void,
        readThreadSnapshot: () => Effect.die("unused readThreadSnapshot"),
        rollbackThread: () => Effect.die("unused rollbackThread"),
        forkThread: ({ sourceProviderThread, targetThreadId }) => {
          const copy = makeThread(targetThreadId);
          const nativeId = `copy of ${sourceProviderThread.nativeThreadRef?.nativeId}`;
          return Effect.succeed({
            ...copy,
            nativeThreadRef: { driver, nativeId, strength: "strong" as const },
          });
        },
      };
      return runtime;
    }),
  } as ProviderAdapter.ProviderAdapter["Service"];
}

const emitRunningAndTerminalTurn = (
  turn: ProviderAdapter.ProviderAdapterTurnInput,
  driver: ProviderDriverKind,
  events: Queue.Queue<ProviderAdapter.ProviderAdapterEvent>,
  terminal:
    | { readonly status: "completed" }
    | {
        readonly status: "failed";
        readonly failure: {
          readonly class: "usage_limit";
          readonly message: string;
          readonly retryable: boolean;
        };
      },
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const providerTurnId = ProviderTurnId.make(`provider-turn:${turn.runId}:${turn.attemptId}`);
    const runningEvent: ProviderAdapter.ProviderAdapterEvent = {
      type: "provider_turn.updated",
      driver,
      providerTurn: {
        id: providerTurnId,
        providerThreadId: turn.providerThread.id,
        nodeId: turn.rootNodeId,
        runAttemptId: turn.attemptId,
        nativeTurnRef: {
          driver,
          nativeId: `native:${turn.attemptId}`,
          strength: "strong",
        },
        ordinal: turn.providerTurnOrdinal,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    };
    const terminalEvent: ProviderAdapter.ProviderAdapterEvent =
      terminal.status === "failed"
        ? {
            type: "turn.terminal",
            driver,
            providerThreadId: turn.providerThread.id,
            providerTurnId,
            runOrdinal: turn.runOrdinal,
            status: "failed",
            failure: { ...terminal.failure, code: null },
            failureItemOrdinal: turn.runOrdinal * 100 + 1,
            threadDisposition: "reusable",
          }
        : {
            type: "turn.terminal",
            driver,
            providerThreadId: turn.providerThread.id,
            providerTurnId,
            runOrdinal: turn.runOrdinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          };
    yield* Queue.offer(events, runningEvent);
    yield* Queue.offer(events, terminalEvent);
  });

function makeEndToEndVoiceBaseLayer(input: {
  readonly name: string;
  readonly baseDir: string;
  readonly audioTurns: Queue.Queue<ProviderAdapter.ProviderAdapterTurnInput>;
  readonly nonAudioTurns: Queue.Queue<ProviderAdapter.ProviderAdapterTurnInput>;
  readonly onAudioStartTurn: (
    turn: ProviderAdapter.ProviderAdapterTurnInput,
    driver: ProviderDriverKind,
    events: Queue.Queue<ProviderAdapter.ProviderAdapterEvent>,
  ) => Effect.Effect<void>;
  readonly onNonAudioStartTurn: (
    turn: ProviderAdapter.ProviderAdapterTurnInput,
    driver: ProviderDriverKind,
    events: Queue.Queue<ProviderAdapter.ProviderAdapterEvent>,
  ) => Effect.Effect<void>;
  readonly nonAudioInjectHistory?: NonNullable<
    ProviderAdapter.ProviderAdapterSessionRuntime["injectHistory"]
  >;
  readonly onNonAudioOpenSession?: () => Effect.Effect<void>;
  readonly onGetProviders?: () => Effect.Effect<void>;
}) {
  const layerDatabase = SqlitePersistence.layerMemory;
  const serverConfigLayer = ServerConfig.layerTest(input.baseDir, input.baseDir);
  const snapshots: ReadonlyArray<ServerProvider> = [
    {
      instanceId: antigravityInstanceId,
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
          slug: audioModelSelection.model,
          name: "Gemini 3.8 Flash",
          isCustom: false,
          supportsAudioInput: true,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    },
    {
      instanceId,
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-22T00:00:00.000Z",
      models: [
        {
          slug: modelSelection.model,
          name: "Non-audio Model",
          isCustom: false,
          supportsAudioInput: false,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    },
  ];
  const providerRegistryLayer = Layer.effect(
    ProviderRegistry.ProviderRegistry,
    Effect.map(ProviderRegistry.ProviderRegistry, (registry) => ({
      ...registry,
      getProviders: Effect.suspend(() => input.onGetProviders?.() ?? Effect.void).pipe(
        Effect.as(snapshots),
      ),
    })),
  ).pipe(Layer.provide(ProviderRegistry.layerEmpty));
  const audioAdapter = makeRecordingAdapter({
    instanceId: antigravityInstanceId,
    driver: ProviderDriverKind.make("antigravity"),
    startedTurns: input.audioTurns,
    onStartTurn: input.onAudioStartTurn,
  });
  const nonAudioAdapter = makeRecordingAdapter({
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    startedTurns: input.nonAudioTurns,
    onStartTurn: input.onNonAudioStartTurn,
    ...(input.nonAudioInjectHistory === undefined
      ? {}
      : { injectHistory: input.nonAudioInjectHistory }),
    ...(input.onNonAudioOpenSession === undefined
      ? {}
      : { onOpenSession: input.onNonAudioOpenSession }),
  });
  const harnessLayer = ProviderReplayHarness.layerWithRegistry(
    { name: input.name },
    ProviderAdapterRegistry.layerFromAdapters([audioAdapter, nonAudioAdapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      settings: {
        providerInstances: {
          [antigravityInstanceId]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
          },
          [instanceId]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
          },
        },
      },
    },
  ).pipe(Layer.provide(providerRegistryLayer));
  const layerCore = Layer.mergeAll(
    serverConfigLayer,
    DocumentText.layer,
    McpProviderSessions.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
    EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
    CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase)),
    ThreadForkService.layer,
    harnessLayer,
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, layerDatabase)));
  return TreeChatService.layer.pipe(Layer.provideMerge(layerCore));
}

function makeEndToEndVoiceLayer(
  input: Parameters<typeof makeEndToEndVoiceBaseLayer>[0] & {
    readonly transcribeVoice: NonNullable<ProviderInstance["transcribeVoice"]>;
  },
) {
  return ChatVoiceTranscriptionService.layer.pipe(
    Layer.provideMerge(makeEndToEndVoiceBaseLayer(input)),
    Layer.provide(voiceProvidersLayer([{ transcribeVoice: input.transcribeVoice }])),
  );
}

const waitForRunStatus = (
  threadId: ThreadId,
  runId: RunId,
  predicate: (run: OrchestrationV2Run) => boolean,
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const check = projections
      .getRun(threadId, runId)
      .pipe(Effect.map((run) => (run !== undefined && predicate(run) ? run : undefined)));
    const initial = yield* check;
    if (initial !== undefined) return initial;
    const stream = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter((event) => event.threadId === threadId && event.type === "run.updated"),
      Stream.mapEffect(() => check),
      Stream.filter((run): run is OrchestrationV2Run => run !== undefined),
      Stream.runHead,
      Effect.forkChild,
    );
    yield* Effect.yieldNow;
    const afterSub = yield* check;
    if (afterSub !== undefined) {
      yield* Fiber.interrupt(stream);
      return afterSub;
    }
    return Option.getOrThrow(yield* Fiber.join(stream));
  });

/** Another thread's turn in the same checkout ends only while no turn holds that workspace. */
const runSiblingTurn = Effect.fn("voiceTranscriptionTest.runSiblingTurn")(function* (
  projectId: ProjectId,
  name: string,
  turns: Queue.Queue<ProviderAdapter.ProviderAdapterTurnInput>,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const threadId = ThreadId.make(`thread-sibling-${name}`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`cmd:sibling-create-${name}`),
    threadId,
    projectId,
    title: "Sibling",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  const run = yield* dispatchPrompt(threadId, `sibling-${name}`, name);
  yield* worker.drain();
  yield* waitForRunStatus(threadId, run.id, ({ status }) => status === "completed");
  yield* worker.drain();
  assert.strictEqual((yield* Queue.take(turns)).message.text, name);
});

const dispatchPrompt = Effect.fn("voiceTranscriptionTest.dispatchPrompt")(function* (
  threadId: ThreadId,
  name: string,
  prompt: string | ChatFileAttachment,
  options: Partial<
    Pick<
      Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
      "freshContext" | "manualContinuationOfRunId" | "modelSelection" | "text"
    >
  > = {},
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const messageId = MessageId.make(`msg-${name}`);
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`cmd:${name}`),
    threadId,
    messageId,
    ...(typeof prompt === "string"
      ? { text: prompt, attachments: [] }
      : {
          text: "[Voice](t3-context://v1/file/file_voice)",
          attachments: [prompt],
          context: makeVoiceContext([{ contextId: "file_voice", attachment: prompt }]),
        }),
    dispatchMode: { type: "start_immediately" },
    modelSelection,
    createdBy: "user",
    creationSource: "web",
    ...options,
  });
  const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
  return runs.find((run) => run.userMessageId === messageId)!;
});

it.effect(
  "waits for pending earlier voice transcripts and refreshes handoff history on provider switch to a non-audio model",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-switch-pending-" });
      const threadId = ThreadId.make("thread-voice-switch-pending");
      const projectId = ProjectId.make("project-voice-switch-pending");
      const firstClip = makeVoiceAttachment("thread-voice-switch-clip-1", "Voice.wav");
      const secondClip = makeVoiceAttachment("thread-voice-switch-clip-2", "Voice 2.wav");
      const secondClipStarted = yield* Deferred.make<void>();
      const releaseSecondClip = yield* Deferred.make<void>();
      const voiceCheckStarted = yield* Deferred.make<void>();
      let checkingSecondRun = false;
      let transcribeCalls = 0;

      const audioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();
      const nonAudioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();

      const layer = makeEndToEndVoiceLayer({
        name: "voice-switch-pending",
        baseDir,
        audioTurns,
        nonAudioTurns,
        onGetProviders: () =>
          checkingSecondRun
            ? Deferred.succeed(voiceCheckStarted, undefined).pipe(Effect.asVoid)
            : Effect.void,
        transcribeVoice: () =>
          Effect.gen(function* () {
            transcribeCalls += 1;
            if (transcribeCalls === 1) return "First spoken part";
            yield* Deferred.succeed(secondClipStarted, undefined);
            yield* Deferred.await(releaseSecondClip);
            return "Second spoken part";
          }),
        onAudioStartTurn: (turn, driver, events) =>
          emitRunningAndTerminalTurn(turn, driver, events, {
            status: "failed",
            failure: {
              class: "usage_limit",
              message: "429 Too Many Requests",
              retryable: true,
            },
          }),
        onNonAudioStartTurn: (turn, driver, events) =>
          emitRunningAndTerminalTurn(turn, driver, events, { status: "completed" }),
      });

      yield* Effect.gen(function* () {
        yield* seedProjectAndThread(projectId, threadId, baseDir);
        yield* writeVoiceAttachmentFile(firstClip);
        yield* writeVoiceAttachmentFile(secondClip);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const voiceMessageId = MessageId.make("msg-switch-voice-1");

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:switch-voice-1"),
          threadId,
          messageId: voiceMessageId,
          text: "[Voice](t3-context://v1/file/file_c1) [Voice](t3-context://v1/file/file_c2)",
          attachments: [firstClip, secondClip],
          context: makeVoiceContext([
            { contextId: "file_c1", attachment: firstClip },
            { contextId: "file_c2", attachment: secondClip },
          ]),
          dispatchMode: { type: "start_immediately" },
          modelSelection: audioModelSelection,
          createdBy: "user",
          creationSource: "web",
        });

        const { runs: runsAfterFirst } = yield* projections.getThreadRecords(threadId, ["runs"]);
        const firstRun = runsAfterFirst[0]!;
        yield* worker.drain();
        yield* waitForRunStatus(threadId, firstRun.id, (run) => run.status === "failed");

        yield* Deferred.await(secondClipStarted);
        yield* waitForVoiceMessage(
          threadId,
          voiceMessageId,
          (msg) =>
            msg.voiceTranscripts?.[firstClip.id]?.status === "completed" &&
            msg.voiceTranscripts?.[secondClip.id]?.status === "pending",
        );

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:switch-voice-2"),
          threadId,
          messageId: MessageId.make("msg-switch-voice-2"),
          text: "continue",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });

        const { runs: runsAfterSecond } = yield* projections.getThreadRecords(threadId, ["runs"]);
        const secondRun = runsAfterSecond.find((run) => run.ordinal === 2)!;
        checkingSecondRun = true;
        const secondStartFiber = yield* worker.drain().pipe(Effect.forkChild);

        yield* Deferred.await(voiceCheckStarted);
        yield* runSiblingTurn(projectId, "switch-pending", nonAudioTurns);
        assert.isTrue(Option.isNone(yield* Queue.poll(nonAudioTurns)));

        yield* Deferred.succeed(releaseSecondClip, undefined);
        yield* Fiber.join(secondStartFiber);
        yield* waitForRunStatus(threadId, secondRun.id, (run) => run.status === "completed");

        const delivered = yield* Queue.take(nonAudioTurns);
        assert.include(delivered.message.text, "First spoken part");
        assert.include(delivered.message.text, "Second spoken part");
        assert.notInclude(delivered.message.text, VOICE_TRANSCRIPTION_PENDING_MARKER);
        assert.deepStrictEqual(delivered.message.attachments, []);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("delivers meeting clips to a non-audio model as words, whatever their file names", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-meeting-" });
    const threadId = ThreadId.make("thread-voice-meeting");
    const projectId = ProjectId.make("project-voice-meeting");
    const unsentClip = makeVoiceAttachment("thread-voice-meeting-clip-1", "u-1-1.wav");
    const ownClip = makeVoiceAttachment("thread-voice-meeting-clip-2", "u-2-1.wav");
    const audioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();
    const nonAudioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();
    let transcribeCalls = 0;

    const layer = makeEndToEndVoiceLayer({
      name: "voice-meeting",
      baseDir,
      audioTurns,
      nonAudioTurns,
      transcribeVoice: () =>
        Effect.sync(() => {
          transcribeCalls += 1;
          return `Spoken part ${transcribeCalls}`;
        }),
      onAudioStartTurn: (turn, driver, events) =>
        emitRunningAndTerminalTurn(turn, driver, events, {
          status: "failed",
          failure: {
            class: "usage_limit",
            message: "429 Too Many Requests",
            retryable: true,
          },
        }),
      onNonAudioStartTurn: (turn, driver, events) =>
        emitRunningAndTerminalTurn(turn, driver, events, { status: "completed" }),
    });

    yield* Effect.gen(function* () {
      yield* seedProjectAndThread(projectId, threadId, baseDir);
      yield* writeVoiceAttachmentFile(unsentClip);
      yield* writeVoiceAttachmentFile(ownClip);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const sendClip = Effect.fnUntraced(function* (
        clip: ChatFileAttachment,
        selection: typeof modelSelection,
      ) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`cmd:${clip.id}`),
          threadId,
          messageId: MessageId.make(`msg-${clip.id}`),
          text: "",
          attachments: [clip],
          context: {
            version: 1,
            records: [
              {
                ...createLiveVoiceContextRecord(),
                payload: { replyMode: "spoken", surface: "meeting" },
              },
            ],
          },
          dispatchMode: { type: "start_immediately" },
          modelSelection: selection,
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
        yield* waitForRunStatus(
          threadId,
          runs.at(-1)!.id,
          (run) => run.status === "failed" || run.status === "completed",
        );
      });

      yield* sendClip(unsentClip, audioModelSelection);
      const heard = yield* Queue.take(audioTurns);
      assert.deepStrictEqual(heard.message.attachments, [unsentClip]);

      yield* sendClip(ownClip, modelSelection);
      const delivered = yield* Queue.take(nonAudioTurns);
      assert.include(delivered.message.text, "Spoken part 1");
      assert.include(delivered.message.text, "Spoken part 2");
      assert.deepStrictEqual(delivered.message.attachments, []);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "fails loudly when an earlier unanswered voice transcript failed on provider switch and delivers it after retry",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-switch-failed-" });
      const threadId = ThreadId.make("thread-voice-switch-failed");
      const projectId = ProjectId.make("project-voice-switch-failed");
      const clip = makeVoiceAttachment("thread-voice-switch-failed-clip", "Voice.wav");
      const attempts = yield* Queue.unbounded<number>();
      let attempt = 0;

      const audioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();
      const nonAudioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();

      const layer = makeEndToEndVoiceLayer({
        name: "voice-switch-failed",
        baseDir,
        audioTurns,
        nonAudioTurns,
        transcribeVoice: () => {
          attempt += 1;
          const current = attempt;
          return Queue.offer(attempts, current).pipe(
            Effect.andThen(
              current <= VOICE_TRANSCRIPTION_MAX_RETRIES + 1
                ? Effect.fail(
                    new ProviderDriverError({
                      driver: ProviderDriverKind.make("antigravity"),
                      instanceId: antigravityInstanceId,
                      detail: "quota exceeded",
                    }),
                  )
                : Effect.succeed("Fix the broken migration"),
            ),
          );
        },
        onAudioStartTurn: (turn, driver, events) =>
          emitRunningAndTerminalTurn(turn, driver, events, {
            status: "failed",
            failure: {
              class: "usage_limit",
              message: "429 Too Many Requests",
              retryable: true,
            },
          }),
        onNonAudioStartTurn: (turn, driver, events) =>
          emitRunningAndTerminalTurn(turn, driver, events, { status: "completed" }),
      });

      yield* Effect.gen(function* () {
        yield* seedProjectAndThread(projectId, threadId, baseDir);
        yield* writeVoiceAttachmentFile(clip);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const chatVoice = yield* ChatVoiceTranscriptionService.ChatVoiceTranscriptionService;
        const voiceMessageId = MessageId.make("msg-switch-failed-1");

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:switch-failed-1"),
          threadId,
          messageId: voiceMessageId,
          text: "[Voice](t3-context://v1/file/file_sf1)",
          attachments: [clip],
          context: makeVoiceContext([{ contextId: "file_sf1", attachment: clip }]),
          dispatchMode: { type: "start_immediately" },
          modelSelection: audioModelSelection,
          createdBy: "user",
          creationSource: "web",
        });

        const { runs: runsAfterFirst } = yield* projections.getThreadRecords(threadId, ["runs"]);
        const firstRun = runsAfterFirst[0]!;
        yield* worker.drain();
        yield* waitForRunStatus(threadId, firstRun.id, (run) => run.status === "failed");

        yield* advanceFailedTranscriptionAttempts(attempts);
        yield* waitForVoiceMessage(
          threadId,
          voiceMessageId,
          (msg) => msg.voiceTranscripts?.[clip.id]?.status === "failed",
        );

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:switch-failed-2"),
          threadId,
          messageId: MessageId.make("msg-switch-failed-2"),
          text: "continue",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });

        const { runs: runsAfterSecond } = yield* projections.getThreadRecords(threadId, ["runs"]);
        const secondRun = runsAfterSecond.find((run) => run.ordinal === 2)!;
        yield* worker.drain();
        const settledSecondRun = yield* waitForRunStatus(
          threadId,
          secondRun.id,
          (run) => run.status === "failed" || run.status === "completed",
        );
        assert.strictEqual(settledSecondRun.status, "failed");
        assert.isTrue(Option.isNone(yield* Queue.poll(nonAudioTurns)));

        const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
          turnItemRunIds: [secondRun.id],
          turnItemTypes: ["error"],
        });
        assert.strictEqual(
          turnItems[0]?.type === "error" ? turnItems[0].failure.code : undefined,
          VOICE_TRANSCRIPTION_FAILED_ERROR_CODE,
        );

        const resumedRunWaiter = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (
              event,
            ): event is Extract<OrchestrationV2DomainEvent, { readonly type: "run.created" }> =>
              event.type === "run.created" &&
              event.threadId === threadId &&
              event.payload.manualContinuationOfRunId === secondRun.id,
          ),
          Stream.map((event) => event.payload),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        yield* chatVoice.retryMessage({ threadId, messageId: voiceMessageId });
        const resumedRun = Option.getOrThrow(yield* Fiber.join(resumedRunWaiter));

        yield* worker.drain();
        yield* waitForRunStatus(threadId, resumedRun.id, (run) => run.status === "completed");

        const delivered = yield* Queue.take(nonAudioTurns);
        assert.include(delivered.message.text, "Fix the broken migration");
        assert.deepStrictEqual(delivered.message.attachments, []);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "waits for pending earlier missed-run voice transcripts on same-provider retry for a non-audio model",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-retry-pending-" });
      const threadId = ThreadId.make("thread-voice-retry-pending");
      const projectId = ProjectId.make("project-voice-retry-pending");
      const clip = makeVoiceAttachment("thread-voice-retry-pending-clip", "Voice.wav");
      const transcribeStarted = yield* Deferred.make<void>();
      const releaseTranscribe = yield* Deferred.make<void>();
      const voiceCheckStarted = yield* Deferred.make<void>();
      let checkingSecondRun = false;

      const audioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();
      const nonAudioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();

      const layer = makeEndToEndVoiceLayer({
        name: "voice-retry-pending",
        baseDir,
        audioTurns,
        nonAudioTurns,
        onGetProviders: () =>
          checkingSecondRun
            ? Deferred.succeed(voiceCheckStarted, undefined).pipe(Effect.asVoid)
            : Effect.void,
        transcribeVoice: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(transcribeStarted, undefined);
            yield* Deferred.await(releaseTranscribe);
            return "Update the parser tests";
          }),
        onAudioStartTurn: () => Effect.void,
        onNonAudioStartTurn: (turn, driver, events) =>
          emitRunningAndTerminalTurn(turn, driver, events, { status: "completed" }),
      });

      yield* Effect.gen(function* () {
        yield* seedProjectAndThread(projectId, threadId, baseDir);
        yield* writeVoiceAttachmentFile(clip);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const voiceMessageId = MessageId.make("msg-retry-pending-1");

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:retry-pending-1"),
          threadId,
          messageId: voiceMessageId,
          text: "[Voice](t3-context://v1/file/file_rp1)",
          attachments: [clip],
          context: makeVoiceContext([{ contextId: "file_rp1", attachment: clip }]),
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });

        yield* Deferred.await(transcribeStarted);
        const { runs: runsAfterFirst } = yield* projections.getThreadRecords(threadId, ["runs"]);
        const firstRun = runsAfterFirst[0]!;
        yield* failVoiceRun(threadId, firstRun, "retry-pending-1");

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:retry-pending-2"),
          threadId,
          messageId: MessageId.make("msg-retry-pending-2"),
          text: "also run lint",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });

        const { runs: runsAfterSecond } = yield* projections.getThreadRecords(threadId, ["runs"]);
        const secondRun = runsAfterSecond.find((run) => run.ordinal === 2)!;
        checkingSecondRun = true;
        const secondStartFiber = yield* worker.drain().pipe(Effect.forkChild);

        yield* Deferred.await(voiceCheckStarted);
        yield* runSiblingTurn(projectId, "retry-pending", nonAudioTurns);
        assert.isTrue(Option.isNone(yield* Queue.poll(nonAudioTurns)));

        yield* Deferred.succeed(releaseTranscribe, undefined);
        yield* Fiber.join(secondStartFiber);
        yield* waitForRunStatus(threadId, secondRun.id, (run) => run.status === "completed");

        const delivered = yield* Queue.take(nonAudioTurns);
        assert.include(delivered.message.text, "Update the parser tests");
        assert.notInclude(delivered.message.text, VOICE_TRANSCRIPTION_PENDING_MARKER);
        assert.deepStrictEqual(delivered.message.attachments, []);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "waits for and delivers an earlier missed voice transcript after a completed provider wake-up on a non-audio model",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-wakeup-missed-" });
      const threadId = ThreadId.make("thread-voice-wakeup-missed");
      const projectId = ProjectId.make("project-voice-wakeup-missed");
      const clip = makeVoiceAttachment("thread-voice-wakeup-missed-clip", "Voice.wav");
      const transcribeStarted = yield* Deferred.make<void>();
      const releaseTranscribe = yield* Deferred.make<void>();
      const voiceCheckStarted = yield* Deferred.make<void>();
      let checkingThirdRun = false;

      const audioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();
      const nonAudioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();

      const layer = makeEndToEndVoiceLayer({
        name: "voice-wakeup-missed",
        baseDir,
        audioTurns,
        nonAudioTurns,
        onGetProviders: () =>
          checkingThirdRun
            ? Deferred.succeed(voiceCheckStarted, undefined).pipe(Effect.asVoid)
            : Effect.void,
        transcribeVoice: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(transcribeStarted, undefined);
            yield* Deferred.await(releaseTranscribe);
            return "Update the parser tests";
          }),
        onAudioStartTurn: () => Effect.void,
        onNonAudioStartTurn: (turn, driver, events) =>
          emitRunningAndTerminalTurn(turn, driver, events, { status: "completed" }),
      });

      yield* Effect.gen(function* () {
        yield* seedProjectAndThread(projectId, threadId, baseDir);
        yield* writeVoiceAttachmentFile(clip);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:wakeup-missed-1"),
          threadId,
          messageId: MessageId.make("msg-wakeup-missed-1"),
          text: "[Voice](t3-context://v1/file/file_wm1)",
          attachments: [clip],
          context: makeVoiceContext([{ contextId: "file_wm1", attachment: clip }]),
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });

        yield* Deferred.await(transcribeStarted);
        const { runs: runsAfterFirst } = yield* projections.getThreadRecords(threadId, ["runs"]);
        yield* failVoiceRun(threadId, runsAfterFirst[0]!, "wakeup-missed-1");

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:wakeup-missed-2"),
          threadId,
          messageId: MessageId.make("msg-wakeup-missed-2"),
          text: "Background job finished.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "agent",
          creationSource: "provider",
        });
        yield* worker.drain();
        const { runs: runsAfterWakeUp } = yield* projections.getThreadRecords(threadId, ["runs"]);
        const wakeUpRun = runsAfterWakeUp.find((run) => run.ordinal === 2)!;
        yield* waitForRunStatus(threadId, wakeUpRun.id, (run) => run.status === "completed");
        yield* Queue.take(nonAudioTurns);
        yield* worker.drain();

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:wakeup-missed-3"),
          threadId,
          messageId: MessageId.make("msg-wakeup-missed-3"),
          text: "also run lint",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });
        const { runs: runsAfterThird } = yield* projections.getThreadRecords(threadId, ["runs"]);
        const thirdRun = runsAfterThird.find((run) => run.ordinal === 3)!;
        checkingThirdRun = true;
        const thirdStartFiber = yield* worker.drain().pipe(Effect.forkChild);

        yield* Deferred.await(voiceCheckStarted);
        yield* runSiblingTurn(projectId, "wakeup-missed", nonAudioTurns);
        assert.isTrue(Option.isNone(yield* Queue.poll(nonAudioTurns)));

        yield* Deferred.succeed(releaseTranscribe, undefined);
        yield* Fiber.join(thirdStartFiber);
        yield* waitForRunStatus(threadId, thirdRun.id, (run) => run.status === "completed");

        const delivered = yield* Queue.take(nonAudioTurns);
        assert.include(delivered.message.text, "Update the parser tests");
        assert.notInclude(delivered.message.text, VOICE_TRANSCRIPTION_PENDING_MARKER);
        assert.deepStrictEqual(delivered.message.attachments, []);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "fails loudly when an earlier missed-run voice transcript failed on same-provider retry and recovers on manual resume",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-retry-failed-" });
      const threadId = ThreadId.make("thread-voice-retry-failed");
      const projectId = ProjectId.make("project-voice-retry-failed");
      const clip = makeVoiceAttachment("thread-voice-retry-failed-clip", "Voice.wav");
      const attempts = yield* Queue.unbounded<number>();
      let attempt = 0;

      const audioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();
      const nonAudioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();

      const layer = makeEndToEndVoiceLayer({
        name: "voice-retry-failed",
        baseDir,
        audioTurns,
        nonAudioTurns,
        transcribeVoice: () => {
          attempt += 1;
          const current = attempt;
          return Queue.offer(attempts, current).pipe(
            Effect.andThen(
              current <= VOICE_TRANSCRIPTION_MAX_RETRIES + 1
                ? Effect.fail(
                    new ProviderDriverError({
                      driver: ProviderDriverKind.make("antigravity"),
                      instanceId: antigravityInstanceId,
                      detail: "temporary transcription failure",
                    }),
                  )
                : Effect.succeed("Check the retry handoff path"),
            ),
          );
        },
        onAudioStartTurn: () => Effect.void,
        onNonAudioStartTurn: (turn, driver, events) =>
          emitRunningAndTerminalTurn(turn, driver, events, { status: "completed" }),
      });

      yield* Effect.gen(function* () {
        yield* seedProjectAndThread(projectId, threadId, baseDir);
        yield* writeVoiceAttachmentFile(clip);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const voiceMessageId = MessageId.make("msg-retry-failed-1");

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:retry-failed-1"),
          threadId,
          messageId: voiceMessageId,
          text: "[Voice](t3-context://v1/file/file_rf1)",
          attachments: [clip],
          context: makeVoiceContext([{ contextId: "file_rf1", attachment: clip }]),
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });

        yield* advanceFailedTranscriptionAttempts(attempts);
        yield* waitForVoiceMessage(
          threadId,
          voiceMessageId,
          (msg) => msg.voiceTranscripts?.[clip.id]?.status === "failed",
        );
        const { runs: runsAfterFirst } = yield* projections.getThreadRecords(threadId, ["runs"]);
        const firstRun = runsAfterFirst[0]!;
        yield* failVoiceRun(threadId, firstRun, "retry-failed-1");

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:retry-failed-2"),
          threadId,
          messageId: MessageId.make("msg-retry-failed-2"),
          text: "also run lint",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });

        const { runs: runsAfterSecond } = yield* projections.getThreadRecords(threadId, ["runs"]);
        const secondRun = runsAfterSecond.find((run) => run.ordinal === 2)!;
        yield* worker.drain();
        const settledSecondRun = yield* waitForRunStatus(
          threadId,
          secondRun.id,
          (run) => run.status === "failed" || run.status === "completed",
        );
        assert.strictEqual(settledSecondRun.status, "failed");
        assert.isTrue(Option.isNone(yield* Queue.poll(nonAudioTurns)));

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:retry-failed-3"),
          threadId,
          messageId: MessageId.make("msg-retry-failed-3"),
          text: "",
          attachments: [],
          manualContinuationOfRunId: secondRun.id,
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });

        yield* waitForVoiceMessage(
          threadId,
          voiceMessageId,
          (msg) => msg.voiceTranscripts?.[clip.id]?.status === "completed",
        );
        const { runs: runsAfterThird } = yield* projections.getThreadRecords(threadId, ["runs"]);
        const thirdRun = runsAfterThird.find((run) => run.ordinal === 3)!;
        yield* worker.drain();
        yield* waitForRunStatus(threadId, thirdRun.id, (run) => run.status === "completed");

        const delivered = yield* Queue.take(nonAudioTurns);
        assert.include(delivered.message.text, "Check the retry handoff path");
        assert.deepStrictEqual(delivered.message.attachments, []);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "marks orphaned pending transcripts failed on one 15-minute timeout so retry and resume recover",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-timeout-recover-" });
      const audioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();
      const nonAudioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();
      const baseLayer = makeEndToEndVoiceBaseLayer({
        name: "voice-timeout-recover",
        baseDir,
        audioTurns,
        nonAudioTurns,
        onAudioStartTurn: () => Effect.void,
        onNonAudioStartTurn: (turn, driver, events) =>
          emitRunningAndTerminalTurn(turn, driver, events, { status: "completed" }),
      });

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

        const seedAndTimeOut = Effect.fn("voiceTimeoutTest.seedAndTimeOut")(function* (
          suffix: string,
          storesTimeout = true,
        ) {
          const projectId = ProjectId.make(`project-voice-timeout-${suffix}`);
          const threadId = ThreadId.make(`thread-voice-timeout-${suffix}`);
          const messageId = MessageId.make(`msg-voice-timeout-${suffix}`);
          const clip = makeVoiceAttachment(`clip-voice-timeout-${suffix}`, "Voice.wav");
          yield* seedProjectAndThread(projectId, threadId, baseDir);
          yield* writeVoiceAttachmentFile(clip);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`cmd:timeout:${suffix}`),
            threadId,
            messageId,
            text: `[Voice](t3-context://v1/file/file_${suffix})`,
            attachments: [clip],
            context: makeVoiceContext([{ contextId: `file_${suffix}`, attachment: clip }]),
            dispatchMode: { type: "start_immediately" },
            modelSelection,
            createdBy: "user",
            creationSource: "web",
          });
          const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
          const run = runs[0]!;
          const drainFiber = yield* worker.drain().pipe(Effect.forkChild);
          yield* runSiblingTurn(projectId, suffix, nonAudioTurns);
          yield* TestClock.adjust("14 minutes");
          assert.isUndefined(drainFiber.pollUnsafe());
          yield* TestClock.adjust("1 minute");
          for (let second = 0; second < 60 && drainFiber.pollUnsafe() === undefined; second += 1) {
            yield* TestClock.adjust("1 second");
          }
          yield* Fiber.join(drainFiber);
          const failedRun = yield* waitForRunStatus(
            threadId,
            run.id,
            (candidate) => candidate.status === "failed",
          );
          assert.strictEqual(failedRun.status, "failed");
          const records = yield* projections.getThreadRecords(threadId, ["messages", "turnItems"]);
          const msg = records.messages.find((candidate) => candidate.id === messageId)!;
          const timedOut = { threadId, messageId, clip, failedRun };
          if (!storesTimeout) {
            assert.strictEqual(msg.voiceTranscripts?.[clip.id]?.status, "pending");
            return timedOut;
          }
          assert.strictEqual(msg.voiceTranscripts?.[clip.id]?.status, "failed");
          assert.strictEqual(
            msg.voiceTranscripts?.[clip.id]?.error,
            "Voice transcription timed out.",
          );
          const item = records.turnItems.find(
            (candidate) => candidate.type === "user_message" && candidate.messageId === messageId,
          );
          assert.strictEqual(
            item?.type === "user_message" ? item.voiceTranscripts?.[clip.id]?.status : undefined,
            "failed",
          );
          return timedOut;
        });

        yield* sql`
          CREATE TEMP TRIGGER fail_voice_timeouts BEFORE INSERT ON orchestration_events
          WHEN NEW.event_id LIKE 'voice-transcript-timeout:%'
          BEGIN SELECT RAISE(ABORT, 'disk is full'); END
        `;
        const unstored = yield* seedAndTimeOut("unstored", false);
        yield* sql`DROP TRIGGER fail_voice_timeouts`;
        const readUnstoredClip = projections
          .getMessagesById(unstored.threadId, [unstored.messageId])
          .pipe(
            Effect.map(
              (messages) => messages.get(unstored.messageId)!.voiceTranscripts![unstored.clip.id]!,
            ),
          );
        const timedOutAttempt = yield* readUnstoredClip;
        yield* orchestrator.dispatch({
          type: "thread.voice-transcript.retry",
          commandId: CommandId.make("cmd:timeout-unstored-retry"),
          threadId: unstored.threadId,
          messageId: unstored.messageId,
        });
        const retriedAttempt = yield* readUnstoredClip;
        assert.notStrictEqual(retriedAttempt.updatedAt, timedOutAttempt.updatedAt);
        yield* orchestrator.dispatch({
          type: "thread.voice-transcript.apply",
          commandId: CommandId.make("cmd:timeout-unstored-late-failure"),
          threadId: unstored.threadId,
          messageId: unstored.messageId,
          attachmentId: unstored.clip.id,
          attempt: timedOutAttempt.updatedAt,
          outcome: { status: "failed", error: "provider unavailable" },
        });
        assert.deepStrictEqual(yield* readUnstoredClip, retriedAttempt);

        const resumeCase = yield* seedAndTimeOut("resume");
        const retryCase = yield* seedAndTimeOut("retry");

        yield* Effect.gen(function* () {
          const chatVoice = yield* ChatVoiceTranscriptionService.ChatVoiceTranscriptionService;

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd:timeout-resume-continue"),
            threadId: resumeCase.threadId,
            messageId: MessageId.make("msg-voice-timeout-resume-continue"),
            text: "",
            attachments: [],
            manualContinuationOfRunId: resumeCase.failedRun.id,
            dispatchMode: { type: "start_immediately" },
            modelSelection,
            createdBy: "user",
            creationSource: "web",
          });
          yield* waitForVoiceMessage(
            resumeCase.threadId,
            resumeCase.messageId,
            (msg) => msg.voiceTranscripts?.[resumeCase.clip.id]?.status === "completed",
          );
          const { runs: resumeRuns } = yield* projections.getThreadRecords(resumeCase.threadId, [
            "runs",
          ]);
          const resumedRun = resumeRuns.find((run) => run.ordinal === 2)!;
          yield* worker.drain();
          yield* waitForRunStatus(
            resumeCase.threadId,
            resumedRun.id,
            (run) => run.status === "completed",
          );
          const resumedTurn = yield* Queue.take(nonAudioTurns);
          assert.include(resumedTurn.message.text, "Recovered after timeout");

          const autoResumeWaiter = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (
                event,
              ): event is Extract<OrchestrationV2DomainEvent, { readonly type: "run.created" }> =>
                event.type === "run.created" &&
                event.threadId === retryCase.threadId &&
                event.payload.manualContinuationOfRunId === retryCase.failedRun.id,
            ),
            Stream.map((event) => event.payload),
            Stream.runHead,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          const retryResult = yield* chatVoice.retryMessage({
            threadId: retryCase.threadId,
            messageId: retryCase.messageId,
          });
          assert.isTrue(retryResult.retried);
          const autoResumedRun = Option.getOrThrow(yield* Fiber.join(autoResumeWaiter));
          yield* worker.drain();
          yield* waitForRunStatus(
            retryCase.threadId,
            autoResumedRun.id,
            (run) => run.status === "completed",
          );
          const retriedTurn = yield* Queue.take(nonAudioTurns);
          assert.include(retriedTurn.message.text, "Recovered after timeout");
        }).pipe(
          Effect.provide(
            ChatVoiceTranscriptionService.layer.pipe(
              Layer.provide(
                voiceProvidersLayer([
                  { transcribeVoice: () => Effect.succeed("Recovered after timeout") },
                ]),
              ),
            ),
          ),
        );
      }).pipe(Effect.provide(baseLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "does not block slash commands on deferred-history providers for earlier failed or pending voice transcripts",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-slash-deferred-" });
      const switchThreadId = ThreadId.make("thread-voice-slash-switch");
      const switchProjectId = ProjectId.make("project-voice-slash-switch");
      const retryThreadId = ThreadId.make("thread-voice-slash-retry");
      const retryProjectId = ProjectId.make("project-voice-slash-retry");
      const switchClip = makeVoiceAttachment("thread-voice-slash-switch-clip", "Voice.wav");
      const retryClip = makeVoiceAttachment("thread-voice-slash-retry-clip", "Voice.wav");
      const switchAttempts = yield* Queue.unbounded<number>();
      const retryAttempts = yield* Queue.unbounded<number>();
      const retryPendingStarted = yield* Deferred.make<void>();
      const releaseRetryPending = yield* Deferred.make<void>();
      let phase: "switch" | "retry" = "switch";
      let switchAttempt = 0;
      let retryAttempt = 0;

      const audioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();
      const nonAudioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();

      const layer = makeEndToEndVoiceLayer({
        name: "voice-slash-deferred",
        baseDir,
        audioTurns,
        nonAudioTurns,
        transcribeVoice: () => {
          if (phase === "switch") {
            switchAttempt += 1;
            const current = switchAttempt;
            return Queue.offer(switchAttempts, current).pipe(
              Effect.andThen(
                current <= VOICE_TRANSCRIPTION_MAX_RETRIES + 1
                  ? Effect.fail(
                      new ProviderDriverError({
                        driver: ProviderDriverKind.make("antigravity"),
                        instanceId: antigravityInstanceId,
                        detail: "quota exceeded",
                      }),
                    )
                  : Effect.succeed("Switch voice request"),
              ),
            );
          }
          retryAttempt += 1;
          const current = retryAttempt;
          return Effect.gen(function* () {
            if (current === 1) {
              yield* Deferred.succeed(retryPendingStarted, undefined);
              yield* Deferred.await(releaseRetryPending);
            }
            yield* Queue.offer(retryAttempts, current);
            if (current <= VOICE_TRANSCRIPTION_MAX_RETRIES + 1) {
              return yield* new ProviderDriverError({
                driver: ProviderDriverKind.make("antigravity"),
                instanceId: antigravityInstanceId,
                detail: "temporary failure",
              });
            }
            return "Retry voice request";
          });
        },
        onAudioStartTurn: (turn, driver, events) =>
          emitRunningAndTerminalTurn(turn, driver, events, {
            status: "failed",
            failure: {
              class: "usage_limit",
              message: "429 Too Many Requests",
              retryable: true,
            },
          }),
        onNonAudioStartTurn: (turn, driver, events) =>
          emitRunningAndTerminalTurn(turn, driver, events, { status: "completed" }),
      });

      yield* Effect.gen(function* () {
        yield* seedProjectAndThread(switchProjectId, switchThreadId, baseDir);
        yield* seedProjectAndThread(retryProjectId, retryThreadId, baseDir);
        yield* writeVoiceAttachmentFile(switchClip);
        yield* writeVoiceAttachmentFile(retryClip);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const chatVoice = yield* ChatVoiceTranscriptionService.ChatVoiceTranscriptionService;

        const switchVoiceMessageId = MessageId.make("msg-slash-switch-1");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:slash-switch-1"),
          threadId: switchThreadId,
          messageId: switchVoiceMessageId,
          text: "[Voice](t3-context://v1/file/file_ss1)",
          attachments: [switchClip],
          context: makeVoiceContext([{ contextId: "file_ss1", attachment: switchClip }]),
          dispatchMode: { type: "start_immediately" },
          modelSelection: audioModelSelection,
          createdBy: "user",
          creationSource: "web",
        });
        const switchFirstRun = (yield* projections.getThreadRecords(switchThreadId, ["runs"]))
          .runs[0]!;
        yield* worker.drain();
        yield* waitForRunStatus(
          switchThreadId,
          switchFirstRun.id,
          (run) => run.status === "failed",
        );
        yield* advanceFailedTranscriptionAttempts(switchAttempts);
        yield* waitForVoiceMessage(
          switchThreadId,
          switchVoiceMessageId,
          (msg) => msg.voiceTranscripts?.[switchClip.id]?.status === "failed",
        );

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:slash-switch-2"),
          threadId: switchThreadId,
          messageId: MessageId.make("msg-slash-switch-2"),
          text: "/status",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });
        const switchStatusRun = (yield* projections.getThreadRecords(switchThreadId, [
          "runs",
        ])).runs.find((run) => run.ordinal === 2)!;
        yield* worker.drain();
        const settledSwitchStatus = yield* waitForRunStatus(
          switchThreadId,
          switchStatusRun.id,
          (run) => run.status === "completed" || run.status === "failed",
        );
        assert.strictEqual(settledSwitchStatus.status, "completed");
        yield* worker.drain();
        const switchStatusTurn = yield* Queue.take(nonAudioTurns);
        assert.strictEqual(switchStatusTurn.message.text, "/status");
        assert.deepStrictEqual(switchStatusTurn.message.attachments, []);

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:slash-switch-3"),
          threadId: switchThreadId,
          messageId: MessageId.make("msg-slash-switch-3"),
          text: "continue",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });
        const switchContinueRun = (yield* projections.getThreadRecords(switchThreadId, [
          "runs",
        ])).runs.find((run) => run.ordinal === 3)!;
        yield* worker.drain();
        const settledSwitchContinue = yield* waitForRunStatus(
          switchThreadId,
          switchContinueRun.id,
          (run) => run.status === "completed" || run.status === "failed",
        );
        assert.strictEqual(settledSwitchContinue.status, "failed");
        assert.isTrue(Option.isNone(yield* Queue.poll(nonAudioTurns)));

        const switchResumedWaiter = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (
              event,
            ): event is Extract<OrchestrationV2DomainEvent, { readonly type: "run.created" }> =>
              event.type === "run.created" &&
              event.threadId === switchThreadId &&
              event.payload.manualContinuationOfRunId === switchContinueRun.id,
          ),
          Stream.map((event) => event.payload),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* chatVoice.retryMessage({
          threadId: switchThreadId,
          messageId: switchVoiceMessageId,
        });
        const switchResumedRun = Option.getOrThrow(yield* Fiber.join(switchResumedWaiter));
        yield* worker.drain();
        yield* waitForRunStatus(
          switchThreadId,
          switchResumedRun.id,
          (run) => run.status === "completed",
        );
        const switchDelivered = yield* Queue.take(nonAudioTurns);
        assert.include(switchDelivered.message.text, "Switch voice request");
        assert.deepStrictEqual(switchDelivered.message.attachments, []);

        phase = "retry";
        const retryVoiceMessageId = MessageId.make("msg-slash-retry-1");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:slash-retry-1"),
          threadId: retryThreadId,
          messageId: retryVoiceMessageId,
          text: "[Voice](t3-context://v1/file/file_sr1)",
          attachments: [retryClip],
          context: makeVoiceContext([{ contextId: "file_sr1", attachment: retryClip }]),
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });
        yield* Deferred.await(retryPendingStarted);
        const retryFirstRun = (yield* projections.getThreadRecords(retryThreadId, ["runs"]))
          .runs[0]!;
        yield* failVoiceRun(retryThreadId, retryFirstRun, "slash-retry-1");

        for (const ordinal of [2, 3]) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`cmd:slash-retry-${ordinal}`),
            threadId: retryThreadId,
            messageId: MessageId.make(`msg-slash-retry-${ordinal}`),
            text: "/status",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            modelSelection,
            createdBy: "user",
            creationSource: "web",
          });
          const retryStatusRun = (yield* projections.getThreadRecords(retryThreadId, [
            "runs",
          ])).runs.find((run) => run.ordinal === ordinal)!;
          yield* worker.drain();
          const settledRetryStatus = yield* waitForRunStatus(
            retryThreadId,
            retryStatusRun.id,
            (run) => run.status === "completed" || run.status === "failed",
          );
          assert.strictEqual(settledRetryStatus.status, "completed");
          yield* worker.drain();
          const retryStatusTurn = yield* Queue.take(nonAudioTurns);
          assert.strictEqual(retryStatusTurn.message.text, "/status");
          assert.deepStrictEqual(retryStatusTurn.message.attachments, []);
        }

        yield* Deferred.succeed(releaseRetryPending, undefined);
        yield* advanceFailedTranscriptionAttempts(retryAttempts);
        yield* waitForVoiceMessage(
          retryThreadId,
          retryVoiceMessageId,
          (msg) => msg.voiceTranscripts?.[retryClip.id]?.status === "failed",
        );

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:slash-retry-4"),
          threadId: retryThreadId,
          messageId: MessageId.make("msg-slash-retry-4"),
          text: "also run lint",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });
        const retryPromptRun = (yield* projections.getThreadRecords(retryThreadId, [
          "runs",
        ])).runs.find((run) => run.ordinal === 4)!;
        yield* worker.drain();
        const settledRetryPrompt = yield* waitForRunStatus(
          retryThreadId,
          retryPromptRun.id,
          (run) => run.status === "completed" || run.status === "failed",
        );
        assert.strictEqual(settledRetryPrompt.status, "failed");
        assert.isTrue(Option.isNone(yield* Queue.poll(nonAudioTurns)));

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:slash-retry-5"),
          threadId: retryThreadId,
          messageId: MessageId.make("msg-slash-retry-5"),
          text: "",
          attachments: [],
          manualContinuationOfRunId: retryPromptRun.id,
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });
        yield* waitForVoiceMessage(
          retryThreadId,
          retryVoiceMessageId,
          (msg) => msg.voiceTranscripts?.[retryClip.id]?.status === "completed",
        );
        const retryResumeRun = (yield* projections.getThreadRecords(retryThreadId, [
          "runs",
        ])).runs.find((run) => run.ordinal === 5)!;
        yield* worker.drain();
        yield* waitForRunStatus(
          retryThreadId,
          retryResumeRun.id,
          (run) => run.status === "completed",
        );
        const retryDelivered = yield* Queue.take(nonAudioTurns);
        assert.include(retryDelivered.message.text, "Retry voice request");
        assert.deepStrictEqual(retryDelivered.message.attachments, []);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "still blocks slash commands on providers with injectHistory and releases the workspace lease while waiting",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-slash-inject-" });
      const projectId = ProjectId.make("project-voice-slash-inject");
      const threadId = ThreadId.make("thread-voice-slash-inject");
      const pendingThreadId = ThreadId.make("thread-voice-slash-inject-pending");
      const siblingThreadId = ThreadId.make("thread-voice-slash-inject-sibling");
      const clip = makeVoiceAttachment("thread-voice-slash-inject-clip", "Voice.wav");
      const pendingClip = makeVoiceAttachment(
        "thread-voice-slash-inject-pending-clip",
        "Voice.wav",
      );
      const attempts = yield* Queue.unbounded<number>();
      const pendingStarted = yield* Deferred.make<void>();
      const pendingSessionOpened = yield* Deferred.make<void>();
      const releasePending = yield* Deferred.make<void>();
      let phase: "pending" | "failed" = "pending";
      let attempt = 0;
      const injectedTexts: Array<string> = [];

      const audioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();
      const nonAudioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();

      const layer = makeEndToEndVoiceLayer({
        name: "voice-slash-inject",
        baseDir,
        audioTurns,
        nonAudioTurns,
        onNonAudioOpenSession: () =>
          Deferred.succeed(pendingSessionOpened, undefined).pipe(Effect.asVoid),
        nonAudioInjectHistory: ({ messages }) =>
          Effect.sync(() => {
            injectedTexts.push(messages.map((message) => message.text).join("\n"));
            return true;
          }),
        transcribeVoice: () => {
          if (phase === "pending") {
            return Effect.gen(function* () {
              yield* Deferred.succeed(pendingStarted, undefined);
              yield* Deferred.await(releasePending);
              return "Injected after releasing lease";
            });
          }
          attempt += 1;
          const current = attempt;
          return Queue.offer(attempts, current).pipe(
            Effect.andThen(
              Effect.fail(
                new ProviderDriverError({
                  driver: ProviderDriverKind.make("antigravity"),
                  instanceId: antigravityInstanceId,
                  detail: "quota exceeded",
                }),
              ),
            ),
          );
        },
        onAudioStartTurn: (turn, driver, events) =>
          emitRunningAndTerminalTurn(turn, driver, events, {
            status: "failed",
            failure: {
              class: "usage_limit",
              message: "429 Too Many Requests",
              retryable: true,
            },
          }),
        onNonAudioStartTurn: (turn, driver, events) =>
          emitRunningAndTerminalTurn(turn, driver, events, { status: "completed" }),
      });

      yield* Effect.gen(function* () {
        yield* seedProjectAndThread(projectId, threadId, baseDir);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        for (const extraThreadId of [pendingThreadId, siblingThreadId]) {
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`cmd:thread:${extraThreadId}`),
            threadId: extraThreadId,
            projectId,
            title: extraThreadId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
        }
        yield* writeVoiceAttachmentFile(clip);
        yield* writeVoiceAttachmentFile(pendingClip);

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:slash-inject-pending-1"),
          threadId: pendingThreadId,
          messageId: MessageId.make("msg-slash-inject-pending-1"),
          text: "[Voice](t3-context://v1/file/file_sip1)",
          attachments: [pendingClip],
          context: makeVoiceContext([{ contextId: "file_sip1", attachment: pendingClip }]),
          dispatchMode: { type: "start_immediately" },
          modelSelection: audioModelSelection,
          createdBy: "user",
          creationSource: "web",
        });
        const pendingFirstRun = (yield* projections.getThreadRecords(pendingThreadId, ["runs"]))
          .runs[0]!;
        yield* worker.drain();
        yield* waitForRunStatus(
          pendingThreadId,
          pendingFirstRun.id,
          (run) => run.status === "failed",
        );
        yield* worker.drain();
        yield* Deferred.await(pendingStarted);

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:slash-inject-pending-2"),
          threadId: pendingThreadId,
          messageId: MessageId.make("msg-slash-inject-pending-2"),
          text: "/status",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });
        const pendingStatusRun = (yield* projections.getThreadRecords(pendingThreadId, [
          "runs",
        ])).runs.find((run) => run.ordinal === 2)!;
        const pendingStatusDrain = yield* worker.drain().pipe(Effect.forkChild);
        yield* Deferred.await(pendingSessionOpened);

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:slash-inject-sibling-1"),
          threadId: siblingThreadId,
          messageId: MessageId.make("msg-slash-inject-sibling-1"),
          text: "unrelated turn in same checkout",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });
        const siblingRun = (yield* projections.getThreadRecords(siblingThreadId, ["runs"]))
          .runs[0]!;
        yield* worker.drain();
        yield* waitForRunStatus(
          siblingThreadId,
          siblingRun.id,
          (run) => run.status === "completed",
        );
        const siblingTurn = yield* Queue.take(nonAudioTurns);
        assert.strictEqual(siblingTurn.message.text, "unrelated turn in same checkout");
        assert.deepStrictEqual(injectedTexts, []);

        yield* Deferred.succeed(releasePending, undefined);
        yield* Fiber.join(pendingStatusDrain);
        yield* waitForRunStatus(
          pendingThreadId,
          pendingStatusRun.id,
          (run) => run.status === "completed",
        );
        const pendingStatusTurn = yield* Queue.take(nonAudioTurns);
        assert.strictEqual(pendingStatusTurn.message.text, "/status");
        assert.isTrue(
          injectedTexts.some((text) => text.includes("Injected after releasing lease")),
        );

        phase = "failed";
        const injectedCountBeforeFailed = injectedTexts.length;
        const voiceMessageId = MessageId.make("msg-slash-inject-1");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:slash-inject-1"),
          threadId,
          messageId: voiceMessageId,
          text: "[Voice](t3-context://v1/file/file_si1)",
          attachments: [clip],
          context: makeVoiceContext([{ contextId: "file_si1", attachment: clip }]),
          dispatchMode: { type: "start_immediately" },
          modelSelection: audioModelSelection,
          createdBy: "user",
          creationSource: "web",
        });
        const firstRun = (yield* projections.getThreadRecords(threadId, ["runs"])).runs[0]!;
        yield* worker.drain();
        yield* waitForRunStatus(threadId, firstRun.id, (run) => run.status === "failed");
        yield* advanceFailedTranscriptionAttempts(attempts);
        yield* waitForVoiceMessage(
          threadId,
          voiceMessageId,
          (msg) => msg.voiceTranscripts?.[clip.id]?.status === "failed",
        );

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:slash-inject-2"),
          threadId,
          messageId: MessageId.make("msg-slash-inject-2"),
          text: "/status",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });
        const secondRun = (yield* projections.getThreadRecords(threadId, ["runs"])).runs.find(
          (run) => run.ordinal === 2,
        )!;
        yield* worker.drain();
        const settledSecondRun = yield* waitForRunStatus(
          threadId,
          secondRun.id,
          (run) => run.status === "completed" || run.status === "failed",
        );
        assert.strictEqual(settledSecondRun.status, "failed");
        assert.strictEqual(injectedTexts.length, injectedCountBeforeFailed);
        assert.isTrue(Option.isNone(yield* Queue.poll(nonAudioTurns)));
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("releases the workspace for each recording retried while its turn waits", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-retry-in-wait-" });
    const projectId = ProjectId.make("project-voice-retry-in-wait");
    const threadId = ThreadId.make("thread-voice-retry-in-wait");
    const failedClips = [
      makeVoiceAttachment("thread-voice-retry-in-wait-clip-1"),
      makeVoiceAttachment("thread-voice-retry-in-wait-clip-2"),
    ];
    const pendingClip = makeVoiceAttachment("thread-voice-retry-in-wait-clip-3");
    const failures = yield* Queue.unbounded<number>();
    const words = ["Third request", "Second request", "First request"];
    const transcriptions = yield* Effect.forEach(words, () =>
      Effect.all({ started: Deferred.make<void>(), done: Deferred.make<void>() }),
    );
    let calls = 0;
    const audioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();
    const nonAudioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();
    const layer = makeEndToEndVoiceLayer({
      name: "voice-retry-in-wait",
      baseDir,
      audioTurns,
      nonAudioTurns,
      transcribeVoice: () =>
        Effect.gen(function* () {
          calls += 1;
          const call = calls - failedClips.length * (VOICE_TRANSCRIPTION_MAX_RETRIES + 1) - 1;
          if (call < 0) {
            yield* Queue.offer(failures, calls);
            return yield* new ProviderDriverError({
              driver: ProviderDriverKind.make("antigravity"),
              instanceId: antigravityInstanceId,
              detail: "quota exceeded",
            });
          }
          yield* Deferred.succeed(transcriptions[call]!.started, undefined);
          yield* Deferred.await(transcriptions[call]!.done);
          return words[call]!;
        }),
      onAudioStartTurn: () => Effect.void,
      onNonAudioStartTurn: (turn, driver, events) =>
        emitRunningAndTerminalTurn(turn, driver, events, { status: "completed" }),
    });

    yield* Effect.gen(function* () {
      yield* seedProjectAndThread(projectId, threadId, baseDir);
      yield* Effect.forEach([...failedClips, pendingClip], writeVoiceAttachmentFile, {
        discard: true,
      });
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const chatVoice = yield* ChatVoiceTranscriptionService.ChatVoiceTranscriptionService;

      const failed: Array<OrchestrationV2Run> = [];
      for (const [index, clip] of failedClips.entries()) {
        const run = yield* dispatchPrompt(threadId, `retry-in-wait-failed-${index}`, clip);
        yield* advanceFailedTranscriptionAttempts(failures);
        yield* waitForVoiceMessage(
          threadId,
          run.userMessageId,
          (msg) => msg.voiceTranscripts?.[clip.id]?.status === "failed",
        );
        yield* worker.drain();
        yield* waitForRunStatus(threadId, run.id, ({ status }) => status === "failed");
        failed.push(run);
      }
      const pending = yield* dispatchPrompt(threadId, "retry-in-wait-pending", pendingClip);
      yield* failVoiceRun(threadId, pending, "retry-in-wait-pending");

      const waiting = yield* dispatchPrompt(threadId, "retry-in-wait", "continue");
      const drain = yield* worker.drain().pipe(Effect.forkChild);
      for (const [index, { started, done }] of transcriptions.entries()) {
        yield* Deferred.await(started);
        yield* runSiblingTurn(projectId, `retry-in-wait-${index}`, nonAudioTurns);
        const next = failed.pop();
        if (next !== undefined) {
          yield* chatVoice.retryMessage({ threadId, messageId: next.userMessageId });
        }
        yield* Deferred.succeed(done, undefined);
      }
      yield* Fiber.join(drain);
      yield* waitForRunStatus(threadId, waiting.id, (run) => run.status === "completed");
      const delivered = yield* Queue.take(nonAudioTurns);
      for (const text of words) assert.include(delivered.message.text, text);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("copies a fast voice agent's session with the recordings in it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-copy-" });
    const threadId = voiceFastThreadIdOf(ThreadId.make("thread-voice-copy"));
    const copyId = voiceFastThreadIdOf(ThreadId.make("thread-voice-copy-2"));
    const audioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();
    const layer = makeEndToEndVoiceLayer({
      name: "voice-copy",
      baseDir,
      audioTurns,
      nonAudioTurns: yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>(),
      transcribeVoice: () => Effect.succeed("Words"),
      onAudioStartTurn: (turn, driver, events) =>
        emitRunningAndTerminalTurn(turn, driver, events, { status: "completed" }),
      onNonAudioStartTurn: () => Effect.void,
    });

    yield* Effect.gen(function* () {
      yield* seedProjectAndThread(ProjectId.make("project-voice-copy"), threadId, baseDir);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const options = { modelSelection: audioModelSelection };
      const talk = yield* dispatchPrompt(threadId, "copy-talk", "Hello", options);
      yield* worker.drain();
      yield* waitForRunStatus(threadId, talk.id, (run) => run.status === "completed");
      const { providerThread: source } = yield* Queue.take(audioTurns);

      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("cmd:copy"),
        sourceThreadId: threadId,
        targetThreadId: copyId,
        sourcePoint: { type: "run", runId: talk.id },
        createdBy: "system",
        creationSource: "server",
      });
      yield* dispatchPrompt(copyId, "copy-prompt", "Hi", options);
      yield* worker.drain();
      const { providerThread: copy } = yield* Queue.take(audioTurns);
      assert.strictEqual(
        copy.nativeThreadRef?.nativeId,
        `copy of ${source.nativeThreadRef?.nativeId}`,
      );
      assert.isNotNull(copy.forkedFrom);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("leaves the recordings of an earlier conversation out of a fresh one", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-fresh-" });
    const threadId = ThreadId.make("thread-voice-fresh");
    const oldClips = [
      makeVoiceAttachment("thread-voice-fresh-old-1"),
      makeVoiceAttachment("thread-voice-fresh-old-2"),
    ] as const;
    const newClip = makeVoiceAttachment("thread-voice-fresh-new");
    const failures = yield* Queue.unbounded<number>();
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let words: string | null = null;
    const audioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();
    const nonAudioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();
    const layer = makeEndToEndVoiceLayer({
      name: "voice-fresh",
      baseDir,
      audioTurns,
      nonAudioTurns,
      transcribeVoice: () =>
        Effect.gen(function* () {
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);
          if (words !== null) return words;
          yield* Queue.offer(failures, 1);
          return yield* new ProviderDriverError({
            driver: ProviderDriverKind.make("antigravity"),
            instanceId: antigravityInstanceId,
            detail: "quota exceeded",
          });
        }),
      onAudioStartTurn: () => Effect.void,
      onNonAudioStartTurn: (turn, driver, events) =>
        emitRunningAndTerminalTurn(turn, driver, events, { status: "completed" }),
    });

    yield* Effect.gen(function* () {
      yield* seedProjectAndThread(ProjectId.make("project-voice-fresh"), threadId, baseDir);
      yield* Effect.forEach([...oldClips, newClip], writeVoiceAttachmentFile, { discard: true });
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const chatVoice = yield* ChatVoiceTranscriptionService.ChatVoiceTranscriptionService;

      const old: Array<OrchestrationV2Run> = [];
      for (const [index, clip] of oldClips.entries()) {
        const run = yield* dispatchPrompt(threadId, `fresh-old-${index}`, clip);
        yield* failVoiceRun(threadId, run, `fresh-old-${index}`);
        old.push(run);
      }
      yield* Deferred.await(started);

      const unblocked = yield* dispatchPrompt(threadId, "fresh-text", "new topic", {
        freshContext: true,
      });
      yield* worker.drain();
      yield* waitForRunStatus(threadId, unblocked.id, (run) => run.status === "completed");
      yield* worker.drain();

      const blocked = yield* dispatchPrompt(threadId, "fresh-voice", newClip, {
        freshContext: true,
      });
      yield* Deferred.succeed(release, undefined);
      for (const _clip of [...oldClips, newClip]) {
        yield* advanceFailedTranscriptionAttempts(failures);
      }
      yield* worker.drain();
      yield* waitForRunStatus(threadId, blocked.id, (run) => run.status === "failed");

      words = "Fresh words";
      yield* chatVoice.retryMessage({ threadId, messageId: old[0]!.userMessageId });
      yield* waitForVoiceMessage(
        threadId,
        old[0]!.userMessageId,
        (msg) => msg.voiceTranscripts?.[oldClips[0].id]?.status === "completed",
      );
      const resumed = yield* dispatchPrompt(threadId, "fresh-resume", "", {
        manualContinuationOfRunId: blocked.id,
      });
      yield* worker.drain();
      yield* waitForRunStatus(threadId, resumed.id, (run) => run.status === "completed");

      const { runs, messages } = yield* projections.getThreadRecords(threadId, [
        "runs",
        "messages",
      ]);
      assert.deepStrictEqual(
        runs.map((run) => run.id),
        [...old, unblocked, blocked, resumed].map((run) => run.id),
      );
      const skipped = messages.find((message) => message.id === old[1]!.userMessageId);
      assert.strictEqual(skipped?.voiceTranscripts?.[oldClips[1].id]?.status, "failed");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("retries what a resumed run sends, and nothing it does not send", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-resume-scope-" });
    const switchThreadId = ThreadId.make("thread-voice-resume-switch");
    const switchClip = makeVoiceAttachment("thread-voice-resume-switch-clip");
    const failures = yield* Queue.unbounded<number>();
    let words: string | null = null;
    const audioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();
    const nonAudioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();
    const layer = makeEndToEndVoiceLayer({
      name: "voice-resume-scope",
      baseDir,
      audioTurns,
      nonAudioTurns,
      transcribeVoice: () =>
        Effect.gen(function* () {
          if (words !== null) return words;
          yield* Queue.offer(failures, 1);
          return yield* new ProviderDriverError({
            driver: ProviderDriverKind.make("antigravity"),
            instanceId: antigravityInstanceId,
            detail: "quota exceeded",
          });
        }),
      onAudioStartTurn: (turn, driver, events) =>
        emitRunningAndTerminalTurn(turn, driver, events, {
          status: "failed",
          failure: { class: "usage_limit", message: "429 Too Many Requests", retryable: true },
        }),
      onNonAudioStartTurn: (turn, driver, events) =>
        emitRunningAndTerminalTurn(turn, driver, events, { status: "completed" }),
    });

    yield* Effect.gen(function* () {
      const projectId = ProjectId.make("project-voice-resume-scope");
      yield* seedProjectAndThread(projectId, switchThreadId, baseDir);
      yield* writeVoiceAttachmentFile(switchClip);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const chatVoice = yield* ChatVoiceTranscriptionService.ChatVoiceTranscriptionService;
      const failRecording = Effect.fn("voiceResumeTest.failRecording")(function* (
        threadId: ThreadId,
        name: string,
        clip: ChatFileAttachment,
        options: Parameters<typeof dispatchPrompt>[3] = {},
      ) {
        const run = yield* dispatchPrompt(threadId, name, clip, options);
        yield* advanceFailedTranscriptionAttempts(failures);
        yield* waitForVoiceMessage(
          threadId,
          run.userMessageId,
          (message) => message.voiceTranscripts?.[clip.id]?.status === "failed",
        );
        yield* worker.drain();
        return yield* waitForRunStatus(threadId, run.id, ({ status }) => status === "failed");
      });

      const accepted = yield* failRecording(switchThreadId, "resume-switch", switchClip, {
        modelSelection: audioModelSelection,
      });
      yield* TestClock.adjust("1 second");
      words = "Words of the switched run";
      const switched = yield* dispatchPrompt(switchThreadId, "resume-switched", "", {
        manualContinuationOfRunId: accepted.id,
      });
      yield* worker.drain();
      const settled = yield* waitForRunStatus(
        switchThreadId,
        switched.id,
        ({ status }) => status === "completed" || status === "failed",
      );
      assert.strictEqual(settled.status, "completed");
      assert.include((yield* Queue.take(nonAudioTurns)).message.text, words);

      for (const way of ["resume", "retry"] as const) {
        const threadId = ThreadId.make(`thread-voice-resume-command-${way}`);
        const otherClip = makeVoiceAttachment(`${threadId}-other-clip`);
        const commandClip = makeVoiceAttachment(`${threadId}-clip`);
        yield* seedProjectAndThread(
          ProjectId.make(`project-voice-resume-command-${way}`),
          threadId,
          baseDir,
        );
        yield* Effect.forEach([otherClip, commandClip], writeVoiceAttachmentFile, {
          discard: true,
        });
        words = null;
        const other = yield* failRecording(threadId, `resume-other-${way}`, otherClip);
        const command = yield* failRecording(threadId, `resume-command-${way}`, commandClip, {
          text: "/review [Voice](t3-context://v1/file/file_voice)",
        });
        yield* TestClock.adjust("1 second");
        words = `words to ${way}`;
        const resumedRun = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filterMap((event) =>
            event.type === "run.created" && event.payload.manualContinuationOfRunId === command.id
              ? Result.succeed(event.payload)
              : Result.failVoid,
          ),
          Stream.runHead,
          Effect.flatMap(Effect.fromOption),
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        if (way === "resume") {
          yield* dispatchPrompt(threadId, "resume-commanded", "", {
            manualContinuationOfRunId: command.id,
          });
        } else {
          yield* chatVoice.retryMessage({ threadId, messageId: command.userMessageId });
        }
        const resumed = yield* Fiber.join(resumedRun);
        yield* worker.drain();
        yield* waitForRunStatus(threadId, resumed.id, ({ status }) => status === "completed");
        assert.strictEqual((yield* Queue.take(nonAudioTurns)).message.text, `/review ${words}`);
        const { messages } = yield* projections.getThreadRecords(threadId, ["messages"]);
        const skipped = messages.find((message) => message.id === other.userMessageId);
        assert.strictEqual(skipped?.voiceTranscripts?.[otherClip.id]?.status, "failed");
        yield* worker.drain();
      }
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "restarts an earlier stale-pending recording on manual resume of a slash command with injectHistory",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-slash-stale-" });
      const projectId = ProjectId.make("project-voice-slash-stale");
      const threadId = ThreadId.make("thread-voice-slash-stale");
      const clip = makeVoiceAttachment("thread-voice-slash-stale-clip");
      const audioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();
      const nonAudioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();
      const injectedTexts: Array<string> = [];
      const firstAttemptStarted = yield* Deferred.make<void>();
      let calls = 0;

      const layer = makeEndToEndVoiceLayer({
        name: "voice-slash-stale",
        baseDir,
        audioTurns,
        nonAudioTurns,
        transcribeVoice: () =>
          Effect.gen(function* () {
            calls += 1;
            if (calls === 1) {
              yield* Deferred.succeed(firstAttemptStarted, undefined);
              return "Stale attempt whose persistence failed";
            }
            return "Recovered stale pending recording";
          }),
        onAudioStartTurn: () => Effect.void,
        onNonAudioStartTurn: (turn, driver, events) =>
          emitRunningAndTerminalTurn(turn, driver, events, { status: "completed" }),
        nonAudioInjectHistory: ({ messages }) =>
          Effect.sync(() => {
            injectedTexts.push(messages.map((message) => message.text).join("\n"));
            return true;
          }),
      });

      yield* Effect.gen(function* () {
        yield* seedProjectAndThread(projectId, threadId, baseDir);
        yield* writeVoiceAttachmentFile(clip);
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

        // Abort voice-transcript.apply so the initial transcription exits while the recording
        // stays pending in storage with no transcription running (like an unsaved timeout).
        yield* sql`
          CREATE TEMP TRIGGER fail_voice_apply BEFORE INSERT ON orchestration_command_receipts
          WHEN NEW.command_type = 'thread.voice-transcript.apply'
          BEGIN SELECT RAISE(ABORT, 'disk is full'); END
        `;
        const firstRun = yield* dispatchPrompt(threadId, "slash-stale-1", clip);
        yield* failVoiceRun(threadId, firstRun, "slash-stale-1");
        yield* Deferred.await(firstAttemptStarted);
        for (let i = 0; i < 4; i += 1) {
          yield* TestClock.adjust("1 second");
        }
        yield* sql`DROP TRIGGER fail_voice_apply`;

        const storedBeforeResume = (yield* projections.getMessagesById(threadId, [
          firstRun.userMessageId,
        ])).get(firstRun.userMessageId);
        assert.strictEqual(storedBeforeResume?.voiceTranscripts?.[clip.id]?.status, "pending");

        const commandRun = yield* dispatchPrompt(threadId, "slash-stale-cmd", "/status");
        yield* failVoiceRun(threadId, commandRun, "slash-stale-cmd");

        yield* TestClock.adjust("1 second");
        const resumed = yield* dispatchPrompt(threadId, "slash-stale-resume", "", {
          manualContinuationOfRunId: commandRun.id,
        });
        yield* worker.drain();
        yield* waitForRunStatus(threadId, resumed.id, (run) => run.status === "completed");

        assert.strictEqual(calls, 2);
        assert.strictEqual((yield* Queue.take(nonAudioTurns)).message.text, "/status");
        assert.isTrue(
          injectedTexts.some((text) => text.includes("Recovered stale pending recording")),
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "creates missing transcript entries for legacy mobile M4A recordings on delivery, retry, and resume",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-legacy-m4a-" });
      const projectId = ProjectId.make("project-voice-legacy-m4a");
      const audioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();
      const nonAudioTurns = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();

      const makeM4aClip = (id: string): ChatFileAttachment => ({
        type: "file",
        id,
        name: "recording-1734300000000-51408ms.m4a",
        mimeType: "audio/mp4",
        sizeBytes: 2048,
      });

      const layer = makeEndToEndVoiceLayer({
        name: "voice-legacy-m4a",
        baseDir,
        audioTurns,
        nonAudioTurns,
        transcribeVoice: () => Effect.succeed("Transcribed legacy M4A"),
        onAudioStartTurn: () => Effect.void,
        onNonAudioStartTurn: (turn, driver, events) =>
          emitRunningAndTerminalTurn(turn, driver, events, { status: "completed" }),
      });

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const chatVoice = yield* ChatVoiceTranscriptionService.ChatVoiceTranscriptionService;

        const seedLegacyM4aRun = Effect.fn("voiceLegacyM4a.seed")(function* (
          threadId: ThreadId,
          name: string,
        ) {
          const clip = makeM4aClip(`${threadId}-clip`);
          yield* seedProjectAndThread(projectId, threadId, baseDir);
          yield* writeVoiceAttachmentFile(clip);
          const run = yield* dispatchPrompt(threadId, name, clip);
          const stored = (yield* projections.getMessagesById(threadId, [run.userMessageId])).get(
            run.userMessageId,
          )!;
          const { voiceTranscripts: _removed, ...withoutTranscripts } = stored;
          const now = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make(`evt:legacy-m4a-strip:${name}`),
                type: "message.updated",
                threadId,
                runId: run.id,
                ...(stored.nodeId === null ? {} : { nodeId: stored.nodeId }),
                occurredAt: now,
                payload: withoutTranscripts,
              },
            ],
          });
          return { run, clip };
        });

        const deliverThreadId = ThreadId.make("thread-legacy-m4a-deliver");
        const { run: deliverRun } = yield* seedLegacyM4aRun(deliverThreadId, "deliver");
        yield* worker.drain();
        yield* waitForRunStatus(
          deliverThreadId,
          deliverRun.id,
          (run) => run.status === "completed",
        );
        const delivered = yield* Queue.take(nonAudioTurns);
        assert.include(delivered.message.text, "Transcribed legacy M4A");
        assert.deepStrictEqual(delivered.message.attachments, []);

        const retryThreadId = ThreadId.make("thread-legacy-m4a-retry");
        const { run: retryRun } = yield* seedLegacyM4aRun(retryThreadId, "retry");
        yield* failVoiceRun(retryThreadId, retryRun, "legacy-m4a-retry");
        const autoResumedWaiter = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filterMap((event) =>
            event.type === "run.created" &&
            event.threadId === retryThreadId &&
            event.payload.manualContinuationOfRunId === retryRun.id
              ? Result.succeed(event.payload)
              : Result.failVoid,
          ),
          Stream.runHead,
          Effect.flatMap(Effect.fromOption),
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        const retried = yield* chatVoice.retryMessage({
          threadId: retryThreadId,
          messageId: retryRun.userMessageId,
        });
        assert.isTrue(retried.retried);
        const autoResumed = yield* Fiber.join(autoResumedWaiter);
        yield* worker.drain();
        yield* waitForRunStatus(retryThreadId, autoResumed.id, (run) => run.status === "completed");
        assert.include((yield* Queue.take(nonAudioTurns)).message.text, "Transcribed legacy M4A");

        const resumeThreadId = ThreadId.make("thread-legacy-m4a-resume");
        const { run: resumeRun } = yield* seedLegacyM4aRun(resumeThreadId, "resume");
        yield* failVoiceRun(resumeThreadId, resumeRun, "legacy-m4a-resume");
        const resumed = yield* dispatchPrompt(resumeThreadId, "resume-cont", "", {
          manualContinuationOfRunId: resumeRun.id,
        });
        yield* worker.drain();
        yield* waitForRunStatus(resumeThreadId, resumed.id, (run) => run.status === "completed");
        assert.include((yield* Queue.take(nonAudioTurns)).message.text, "Transcribed legacy M4A");

        const cancelledThreadId = ThreadId.make("thread-legacy-m4a-cancelled");
        const { run: cancelledRun } = yield* seedLegacyM4aRun(cancelledThreadId, "cancelled");
        const cancelledAt = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("evt:legacy-m4a-cancel-before-start"),
              type: "run.updated",
              threadId: cancelledThreadId,
              runId: cancelledRun.id,
              ...(cancelledRun.rootNodeId === null ? {} : { nodeId: cancelledRun.rootNodeId }),
              occurredAt: cancelledAt,
              payload: {
                ...cancelledRun,
                status: "cancelled",
                startedAt: null,
                completedAt: cancelledAt,
              },
            },
          ],
        });
        const cancelledRetry = yield* chatVoice.retryMessage({
          threadId: cancelledThreadId,
          messageId: cancelledRun.userMessageId,
        });
        assert.isFalse(cancelledRetry.retried);
        const cancelledMessage = (yield* projections.getMessagesById(cancelledThreadId, [
          cancelledRun.userMessageId,
        ])).get(cancelledRun.userMessageId);
        assert.isUndefined(cancelledMessage?.voiceTranscripts);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "guards preceding voice transcript initialization and manual resume against missing, unrelated, and cancelled-before-start parts",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-preceding-guards-" });
      const projectId = ProjectId.make("project-voice-preceding-guards");
      let transcribeCalls = 0;

      const layer = makeTestLayer("voice-preceding-guards", baseDir, () => {
        transcribeCalls += 1;
        return Effect.succeed("Transcribed preceding clip");
      });

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;

        const stripTranscripts = Effect.fn("voicePrecedingGuards.strip")(function* (
          threadId: ThreadId,
          messageId: MessageId,
          suffix: string,
        ) {
          const stored = (yield* projections.getMessagesById(threadId, [messageId])).get(
            messageId,
          )!;
          const { voiceTranscripts: _removed, ...withoutTranscripts } = stored;
          const now = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make(`evt:preceding-strip:${suffix}`),
                type: "message.updated",
                threadId,
                ...(stored.runId === null ? {} : { runId: stored.runId }),
                ...(stored.nodeId === null ? {} : { nodeId: stored.nodeId }),
                occurredAt: now,
                payload: withoutTranscripts,
              },
            ],
          });
        });

        const initThreadId = ThreadId.make("thread-preceding-init");
        yield* seedProjectAndThread(projectId, initThreadId, baseDir);
        const initClip = makeVoiceAttachment("thread-preceding-init-clip");
        yield* writeVoiceAttachmentFile(initClip);
        const initEarlierId = MessageId.make("msg-preceding-init-earlier");
        const initFinalId = MessageId.make("msg-preceding-init-final");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:preceding-init-earlier"),
          threadId: initThreadId,
          messageId: initEarlierId,
          text: "",
          attachments: [initClip],
          context: {
            version: 1,
            records: [
              createLiveVoiceContextRecord({ chunkRole: "preliminary", utteranceId: "utt-init" }),
            ],
          },
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });
        yield* waitForVoiceMessage(
          initThreadId,
          initEarlierId,
          (message) => message.voiceTranscripts?.[initClip.id]?.status === "completed",
        );
        yield* stripTranscripts(initThreadId, initEarlierId, "init-earlier");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:preceding-init-final"),
          threadId: initThreadId,
          messageId: initFinalId,
          text: LIVE_VOICE_FINALIZE_ONLY_TEXT,
          attachments: [],
          context: {
            version: 1,
            records: [
              createLiveVoiceContextRecord({
                chunkRole: "final",
                utteranceId: "utt-init",
                precedingMessageIds: [initEarlierId],
              }),
            ],
          },
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });
        const initFinalMessage = (yield* projections.getMessagesById(initThreadId, [
          initFinalId,
        ])).get(initFinalId)!;
        const initResolution = yield* prepareVoiceMessageForStart({
          threadId: initThreadId,
          message: initFinalMessage,
          earlierRunIds: [],
          resumedAt: undefined,
          modelSelections: [modelSelection],
          providerRegistry: Option.some({ getProviders: Effect.succeed([]) }),
          eventSink,
          projectionStore: projections,
        });
        assert.notStrictEqual(initResolution._tag, "failed");
        if (initResolution._tag === "waiting") {
          yield* initResolution.wait;
        }
        const initEarlierAfter = (yield* projections.getMessagesById(initThreadId, [
          initEarlierId,
        ])).get(initEarlierId)!;
        assert.strictEqual(initEarlierAfter.voiceTranscripts?.[initClip.id]?.status, "completed");

        const unrelatedThreadId = ThreadId.make("thread-preceding-unrelated");
        yield* seedProjectAndThread(projectId, unrelatedThreadId, baseDir);
        const unrelatedClip = makeVoiceAttachment("thread-preceding-unrelated-clip");
        yield* writeVoiceAttachmentFile(unrelatedClip);
        const unrelatedId = MessageId.make("msg-preceding-unrelated-other");
        const unrelatedFinalId = MessageId.make("msg-preceding-unrelated-final");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:preceding-unrelated-other"),
          threadId: unrelatedThreadId,
          messageId: unrelatedId,
          text: "",
          attachments: [unrelatedClip],
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });
        yield* waitForVoiceMessage(
          unrelatedThreadId,
          unrelatedId,
          (message) => message.voiceTranscripts?.[unrelatedClip.id]?.status === "completed",
        );
        yield* stripTranscripts(unrelatedThreadId, unrelatedId, "unrelated");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:preceding-unrelated-final"),
          threadId: unrelatedThreadId,
          messageId: unrelatedFinalId,
          text: LIVE_VOICE_FINALIZE_ONLY_TEXT,
          attachments: [],
          context: {
            version: 1,
            records: [
              createLiveVoiceContextRecord({
                chunkRole: "final",
                utteranceId: "utt-unrelated",
                precedingMessageIds: [unrelatedId],
              }),
            ],
          },
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });
        const unrelatedRuns = (yield* projections.getThreadRecords(unrelatedThreadId, ["runs"]))
          .runs;
        const unrelatedFinalRun = unrelatedRuns.find(
          (run) => run.userMessageId === unrelatedFinalId,
        )!;
        yield* failVoiceRun(unrelatedThreadId, unrelatedFinalRun, "preceding-unrelated-final");
        const unrelatedProjection = yield* projections.getThreadRecords(unrelatedThreadId, [
          "runs",
          "attempts",
          "providerTurns",
        ]);
        const emittedUnrelated: Array<MessageId> = [];
        const callsBeforeUnrelatedResume = transcribeCalls;
        yield* ChatVoiceTranscriptCommands.retryVoiceFailedManualContinuation({
          threadId: unrelatedThreadId,
          manualContinuationOfRunId: unrelatedFinalRun.id,
          projection: unrelatedProjection,
          projectionStore: projections,
          emit: (event) =>
            Effect.sync(() => {
              emittedUnrelated.push(event.payload.id);
            }),
          onProjectionError: (cause) =>
            new ProviderDriverError({
              driver: ProviderDriverKind.make("codex"),
              instanceId,
              detail: String(cause),
            }),
        });
        assert.deepStrictEqual(emittedUnrelated, []);
        const unrelatedFinalMessage = (yield* projections.getMessagesById(unrelatedThreadId, [
          unrelatedFinalId,
        ])).get(unrelatedFinalId)!;
        const unrelatedResume = yield* prepareVoiceMessageForStart({
          threadId: unrelatedThreadId,
          message: unrelatedFinalMessage,
          earlierRunIds: [],
          resumedAt: yield* DateTime.now,
          modelSelections: [modelSelection],
          providerRegistry: Option.some({ getProviders: Effect.succeed([]) }),
          eventSink,
          projectionStore: projections,
        });
        assert.strictEqual(unrelatedResume._tag, "failed");
        const unrelatedStored = (yield* projections.getMessagesById(unrelatedThreadId, [
          unrelatedId,
        ])).get(unrelatedId)!;
        assert.isUndefined(unrelatedStored.voiceTranscripts);
        assert.strictEqual(transcribeCalls, callsBeforeUnrelatedResume);

        const cancelledThreadId = ThreadId.make("thread-preceding-cancelled");
        yield* seedProjectAndThread(projectId, cancelledThreadId, baseDir);
        const cancelledClip = makeVoiceAttachment("thread-preceding-cancelled-clip");
        yield* writeVoiceAttachmentFile(cancelledClip);
        const cancelledEarlierId = MessageId.make("msg-preceding-cancelled-earlier");
        const cancelledFinalId = MessageId.make("msg-preceding-cancelled-final");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:preceding-cancelled-earlier"),
          threadId: cancelledThreadId,
          messageId: cancelledEarlierId,
          text: "",
          attachments: [cancelledClip],
          context: {
            version: 1,
            records: [
              createLiveVoiceContextRecord({
                chunkRole: "preliminary",
                utteranceId: "utt-cancelled",
              }),
            ],
          },
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });
        yield* waitForVoiceMessage(
          cancelledThreadId,
          cancelledEarlierId,
          (message) => message.voiceTranscripts?.[cancelledClip.id]?.status === "completed",
        );
        yield* stripTranscripts(cancelledThreadId, cancelledEarlierId, "cancelled-earlier");
        const cancelledEarlierRun = (yield* projections.getThreadRecords(cancelledThreadId, [
          "runs",
        ])).runs.find((run) => run.userMessageId === cancelledEarlierId)!;
        const cancelledAt = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("evt:preceding-cancelled-before-start"),
              type: "run.updated",
              threadId: cancelledThreadId,
              runId: cancelledEarlierRun.id,
              ...(cancelledEarlierRun.rootNodeId === null
                ? {}
                : { nodeId: cancelledEarlierRun.rootNodeId }),
              occurredAt: cancelledAt,
              payload: {
                ...cancelledEarlierRun,
                status: "cancelled",
                startedAt: null,
                completedAt: cancelledAt,
              },
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:preceding-cancelled-final"),
          threadId: cancelledThreadId,
          messageId: cancelledFinalId,
          text: LIVE_VOICE_FINALIZE_ONLY_TEXT,
          attachments: [],
          context: {
            version: 1,
            records: [
              createLiveVoiceContextRecord({
                chunkRole: "final",
                utteranceId: "utt-cancelled",
                precedingMessageIds: [cancelledEarlierId],
              }),
            ],
          },
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });
        const cancelledFinalMessage = (yield* projections.getMessagesById(cancelledThreadId, [
          cancelledFinalId,
        ])).get(cancelledFinalId)!;
        const cancelledResume = yield* prepareVoiceMessageForStart({
          threadId: cancelledThreadId,
          message: cancelledFinalMessage,
          earlierRunIds: [],
          resumedAt: yield* DateTime.now,
          modelSelections: [modelSelection],
          providerRegistry: Option.some({ getProviders: Effect.succeed([]) }),
          eventSink,
          projectionStore: projections,
        });
        assert.strictEqual(cancelledResume._tag, "failed");
        const cancelledEarlierAfter = (yield* projections.getMessagesById(cancelledThreadId, [
          cancelledEarlierId,
        ])).get(cancelledEarlierId)!;
        assert.isUndefined(cancelledEarlierAfter.voiceTranscripts);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "unblocks the fast voice thread when a pending parent run is cancelled before starting",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-fast-cancel-" });
      const projectId = ProjectId.make("project-voice-fast-cancel");
      const parentThreadId = ThreadId.make("thread-voice-fast-cancel");
      const fastThreadId = voiceFastThreadIdOf(parentThreadId);
      const blockerClip = makeVoiceAttachment("voice-fast-cancel-blocker");
      const cancelledClip = makeVoiceAttachment("voice-fast-cancel-1");
      const laterClip = makeVoiceAttachment("voice-fast-cancel-2");
      const inFlightClipA = makeVoiceAttachment("voice-fast-cancel-3a");
      const inFlightClipB = makeVoiceAttachment("voice-fast-cancel-3b");
      const blockerStarted = yield* Deferred.make<void>();
      const releaseBlocker = yield* Deferred.make<void>();
      const inFlightStarted = yield* Deferred.make<void>();
      const releaseInFlight = yield* Deferred.make<void>();
      let transcribeCalls = 0;

      const layer = makeTestLayer("voice-fast-cancel", baseDir, () =>
        Effect.gen(function* () {
          transcribeCalls += 1;
          const call = transcribeCalls;
          if (call === 1) {
            yield* Deferred.succeed(blockerStarted, undefined);
            yield* Deferred.await(releaseBlocker);
            return "Blocker words";
          }
          if (call === 2) return "Cancelled parent clip words";
          if (call === 3) return "Later clip words";
          if (call === 4) {
            yield* Deferred.succeed(inFlightStarted, undefined);
            yield* Deferred.await(releaseInFlight);
            return "In-flight part A words";
          }
          return "In-flight part B words";
        }),
      );

      yield* Effect.gen(function* () {
        yield* seedProjectAndThread(projectId, parentThreadId, baseDir);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:thread:fast-cancel"),
          threadId: fastThreadId,
          projectId,
          title: "Fast Voice Thread",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "system",
          creationSource: "server",
        });
        yield* Effect.forEach(
          [blockerClip, cancelledClip, laterClip, inFlightClipA, inFlightClipB],
          writeVoiceAttachmentFile,
          { discard: true },
        );

        const slowContext = (contextId: string, attachment: ChatFileAttachment) => {
          const base = makeVoiceContext([{ contextId, attachment }]);
          return {
            ...base,
            records: [
              ...base.records,
              {
                ...createLiveVoiceContextRecord(),
                payload: { duplex: { track: "slow" as const } },
              },
            ],
          };
        };

        const blockerMsgId = MessageId.make("msg-fast-cancel-blocker");
        const cancelledMsgId = MessageId.make("msg-fast-cancel-1");
        const laterMsgId = MessageId.make("msg-fast-cancel-2");
        const fastCancelledMsgId = voiceFastMessageIdOf(cancelledMsgId);
        const fastLaterMsgId = voiceFastMessageIdOf(laterMsgId);

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:fast-cancel:blocker"),
          threadId: parentThreadId,
          messageId: blockerMsgId,
          text: "[Voice](t3-context://v1/file/file_blocker)",
          attachments: [blockerClip],
          context: slowContext("file_blocker", blockerClip),
          dispatchMode: { type: "queue_after_active" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });
        yield* Deferred.await(blockerStarted);

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:fast-cancel:parent-1"),
          threadId: parentThreadId,
          messageId: cancelledMsgId,
          text: "[Voice](t3-context://v1/file/file_1)",
          attachments: [cancelledClip],
          context: slowContext("file_1", cancelledClip),
          dispatchMode: { type: "queue_after_active" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:fast-cancel:fast-1"),
          threadId: fastThreadId,
          messageId: fastCancelledMsgId,
          text: "[Voice](t3-context://v1/file/file_1)",
          attachments: [cancelledClip],
          context: makeVoiceContext([{ contextId: "file_1", attachment: cancelledClip }]),
          dispatchMode: { type: "queue_after_active" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:fast-cancel:parent-2"),
          threadId: parentThreadId,
          messageId: laterMsgId,
          text: "[Voice](t3-context://v1/file/file_2)",
          attachments: [laterClip],
          context: slowContext("file_2", laterClip),
          dispatchMode: { type: "queue_after_active" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:fast-cancel:fast-2"),
          threadId: fastThreadId,
          messageId: fastLaterMsgId,
          text: "[Voice](t3-context://v1/file/file_2)",
          attachments: [laterClip],
          context: makeVoiceContext([{ contextId: "file_2", attachment: laterClip }]),
          dispatchMode: { type: "queue_after_active" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });

        for (let i = 0; i < 10; i += 1) yield* Effect.yieldNow;
        assert.strictEqual(transcribeCalls, 1);

        const parentCancelledRun = (yield* projections.getThreadRecords(parentThreadId, [
          "runs",
        ])).runs.find((run) => run.userMessageId === cancelledMsgId)!;
        yield* orchestrator.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make("cmd:fast-cancel:cancel-parent-1"),
          threadId: parentThreadId,
          runId: parentCancelledRun.id,
        });

        const fastFirst = yield* waitForVoiceMessage(
          fastThreadId,
          fastCancelledMsgId,
          (message) => message.voiceTranscripts?.[cancelledClip.id]?.status === "completed",
        );
        assert.strictEqual(
          fastFirst.voiceTranscripts?.[cancelledClip.id]?.transcript,
          "Cancelled parent clip words",
        );

        yield* Deferred.succeed(releaseBlocker, undefined);
        const fastSecond = yield* waitForVoiceMessage(
          fastThreadId,
          fastLaterMsgId,
          (message) => message.voiceTranscripts?.[laterClip.id]?.status === "completed",
        );
        assert.strictEqual(
          fastSecond.voiceTranscripts?.[laterClip.id]?.transcript,
          "Later clip words",
        );

        const parentCancelledMessage = (yield* projections.getMessagesById(parentThreadId, [
          cancelledMsgId,
        ])).get(cancelledMsgId);
        assert.strictEqual(
          parentCancelledMessage?.voiceTranscripts?.[cancelledClip.id]?.status,
          "pending",
        );
        assert.strictEqual(transcribeCalls, 3);

        const inFlightMsgId = MessageId.make("msg-fast-cancel-3");
        const fastInFlightMsgId = voiceFastMessageIdOf(inFlightMsgId);
        const multiBaseContext = makeVoiceContext([
          { contextId: "file_3a", attachment: inFlightClipA },
          { contextId: "file_3b", attachment: inFlightClipB },
        ]);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:fast-cancel:parent-3"),
          threadId: parentThreadId,
          messageId: inFlightMsgId,
          text: "[Voice](t3-context://v1/file/file_3a) [Voice](t3-context://v1/file/file_3b)",
          attachments: [inFlightClipA, inFlightClipB],
          context: {
            ...multiBaseContext,
            records: [
              ...multiBaseContext.records,
              {
                ...createLiveVoiceContextRecord(),
                payload: { duplex: { track: "slow" as const } },
              },
            ],
          },
          dispatchMode: { type: "queue_after_active" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });
        yield* Deferred.await(inFlightStarted);

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:fast-cancel:fast-3"),
          threadId: fastThreadId,
          messageId: fastInFlightMsgId,
          text: "[Voice](t3-context://v1/file/file_3a) [Voice](t3-context://v1/file/file_3b)",
          attachments: [inFlightClipA, inFlightClipB],
          context: multiBaseContext,
          dispatchMode: { type: "queue_after_active" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });
        const parentInFlightRun = (yield* projections.getThreadRecords(parentThreadId, [
          "runs",
        ])).runs.find((run) => run.userMessageId === inFlightMsgId)!;
        yield* orchestrator.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make("cmd:fast-cancel:cancel-parent-3"),
          threadId: parentThreadId,
          runId: parentInFlightRun.id,
        });
        for (let i = 0; i < 10; i += 1) yield* Effect.yieldNow;
        assert.strictEqual(transcribeCalls, 4);

        yield* Deferred.succeed(releaseInFlight, undefined);
        const fastThird = yield* waitForVoiceMessage(
          fastThreadId,
          fastInFlightMsgId,
          (message) =>
            message.voiceTranscripts?.[inFlightClipA.id]?.status === "completed" &&
            message.voiceTranscripts?.[inFlightClipB.id]?.status === "completed",
        );
        assert.strictEqual(
          fastThird.voiceTranscripts?.[inFlightClipA.id]?.transcript,
          "In-flight part A words",
        );
        assert.strictEqual(
          fastThird.voiceTranscripts?.[inFlightClipB.id]?.transcript,
          "In-flight part B words",
        );
        assert.strictEqual(transcribeCalls, 5);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "still runs the plain fallback when a queued voice message is promoted to an active run mid-transcription",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-promoted-fallback-" });
      const projectId = ProjectId.make("project-voice-promoted-fallback");
      const threadId = ThreadId.make("thread-voice-promoted-fallback");
      const clip = makeVoiceAttachment("voice-promoted-fallback-clip");
      const longWav = encodeSpeechWav(new Float32Array(32_000).fill(0.1));
      const firstStarted = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      let calls = 0;

      const layer = makeTestLayer("voice-promoted-fallback", baseDir, () =>
        Effect.gen(function* () {
          calls += 1;
          if (calls === 1) {
            yield* Deferred.succeed(firstStarted, undefined);
            yield* Deferred.await(releaseFirst);
            return "No times here";
          }
          return "Promoted fallback words";
        }),
      );

      yield* Effect.gen(function* () {
        yield* seedProjectAndThread(projectId, threadId, baseDir);
        const config = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        const filePath = resolveAttachmentPath({
          attachmentsDir: config.attachmentsDir,
          attachment: clip,
        })!;
        yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
        yield* fs.writeFile(filePath, longWav);

        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;

        const activeMsgId = MessageId.make("msg-promoted-active");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:promoted-active"),
          threadId,
          messageId: activeMsgId,
          text: "Active turn",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });

        const promotedMsgId = MessageId.make("msg-promoted-voice");
        const baseContext = makeVoiceContext([{ contextId: "file_promoted", attachment: clip }]);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:promoted-voice"),
          threadId,
          messageId: promotedMsgId,
          text: "[Voice](t3-context://v1/file/file_promoted)",
          attachments: [clip],
          context: {
            ...baseContext,
            records: [
              ...baseContext.records,
              createLiveVoiceContextRecord({
                selections: [{ text: "target", atMs: 500 }],
              }),
            ],
          },
          dispatchMode: { type: "queue_after_active" },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
        });
        yield* Deferred.await(firstStarted);

        const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
        const activeRun = runs.find((run) => run.userMessageId === activeMsgId)!;
        const queuedRun = runs.find((run) => run.userMessageId === promotedMsgId)!;
        yield* orchestrator.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make("cmd:promoted-cancel-old"),
          threadId,
          runId: queuedRun.id,
        });
        const stored = (yield* projections.getMessagesById(threadId, [promotedMsgId])).get(
          promotedMsgId,
        )!;
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("evt:promoted-rebind-run"),
              type: "message.updated",
              threadId,
              runId: activeRun.id,
              ...(stored.nodeId === null ? {} : { nodeId: stored.nodeId }),
              occurredAt: now,
              payload: { ...stored, runId: activeRun.id },
            },
          ],
        });

        yield* Deferred.succeed(releaseFirst, undefined);
        const completed = yield* waitForVoiceMessage(
          threadId,
          promotedMsgId,
          (message) => message.voiceTranscripts?.[clip.id]?.status === "completed",
        );
        assert.strictEqual(
          completed.voiceTranscripts?.[clip.id]?.transcript,
          "Promoted fallback words",
        );
        assert.strictEqual(calls, 2);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
