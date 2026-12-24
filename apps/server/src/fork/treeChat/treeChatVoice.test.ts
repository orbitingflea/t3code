import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import { CommandId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  TreeChatNode,
  TreeChatStreamEvent,
  TreeChatVoiceAttachment,
  TreeNodeId,
} from "@t3tools/contracts/fork/treeChat";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import {
  treeChatVoiceMessageId,
  treeVoiceToFileAttachment,
} from "@t3tools/shared/fork/voiceTranscription";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadForkService from "../../orchestration-v2/ThreadForkService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as ChatVoiceTranscriptionService from "../voiceTranscription/ChatVoiceTranscriptionService.ts";
import {
  VOICE_TRANSCRIPTION_MAX_RETRIES,
  VOICE_TRANSCRIPTION_RETRY_DELAY,
} from "../voiceTranscription/voiceTranscriptionRunner.ts";
import * as TreeChatService from "./TreeChatService.ts";

const instanceId = ProviderInstanceId.make("codex");
const antigravityInstanceId = ProviderInstanceId.make("antigravity");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for Tree Chat voice tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

const wavBytes = encodeSpeechWav(new Float32Array(1_600).fill(0.1));

function makeTreeVoice(id: string, fileName = "Voice.wav"): TreeChatVoiceAttachment {
  return {
    attachmentId: ChatAttachmentId.make(id),
    fileName,
    mimeType: "audio/wav",
    sizeBytes: wavBytes.byteLength,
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

function makeBaseLayer(
  name: string,
  baseDir: string,
  wrapThreadManagement?: (
    real: ThreadManagementService.ThreadManagementServiceShape,
  ) => ThreadManagementService.ThreadManagementServiceShape,
) {
  const layerDatabase = SqlitePersistence.layerMemory;
  const serverConfigLayer = ServerConfig.layerTest(baseDir, baseDir);
  const harnessLayer = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  const coreLayer = Layer.mergeAll(
    serverConfigLayer,
    DocumentText.layer,
    ServerSettings.layerTest(),
    McpProviderSessions.layer,
    CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
    EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
    ThreadForkService.layer,
    harnessLayer,
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, layerDatabase)));
  const rawThreadManagementLayer = ThreadManagementService.layer.pipe(
    Layer.provideMerge(coreLayer),
  );
  const threadManagementLayer =
    wrapThreadManagement === undefined
      ? rawThreadManagementLayer
      : Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.map(ThreadManagementService.ThreadManagementService, wrapThreadManagement),
        ).pipe(Layer.provideMerge(rawThreadManagementLayer));
  return TreeChatService.layerWithOptions({ isEnabled: () => true }).pipe(
    Layer.provideMerge(threadManagementLayer),
  );
}

function makeTestLayer(
  name: string,
  baseDir: string,
  transcribeVoice: NonNullable<ProviderInstance["transcribeVoice"]>,
  wrapThreadManagement?: (
    real: ThreadManagementService.ThreadManagementServiceShape,
  ) => ThreadManagementService.ThreadManagementServiceShape,
) {
  return ChatVoiceTranscriptionService.layer.pipe(
    Layer.provideMerge(makeBaseLayer(name, baseDir, wrapThreadManagement)),
    Layer.provide(makeProviderInstanceRegistryLayer(transcribeVoice)),
  );
}

const seedProjectAndThread = Effect.fn("treeChatVoiceTest.seed")(function* (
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
      title: "Tree Voice Test",
      workspaceRoot,
      defaultModelSelection: modelSelection,
      scripts: [],
      createdAt: now,
      updatedAt: now,
    },
  });
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`cmd:create:${threadId}`),
    threadId,
    projectId,
    title: "Tree Voice Thread",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
});

const writeVoiceFile = Effect.fn("treeChatVoiceTest.writeVoiceFile")(function* (
  voice: TreeChatVoiceAttachment,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const target = resolveAttachmentPath({
    attachmentsDir: config.attachmentsDir,
    attachment: treeVoiceToFileAttachment(voice),
  });
  assert.isNotNull(target);
  yield* fs.makeDirectory(path.dirname(target), { recursive: true });
  yield* fs.writeFile(target, wavBytes);
});

const awaitTreeNodeVoiceStatus = Effect.fn("treeChatVoiceTest.awaitStatus")(function* (
  threadId: ThreadId,
  nodeId: TreeNodeId,
  status: "completed" | "failed",
) {
  const treeChat = yield* TreeChatService.TreeChatService;
  const waitFiber = yield* Effect.forkChild(
    treeChat.subscribe(threadId).pipe(
      Stream.filter(
        (event): event is Extract<TreeChatStreamEvent, { readonly type: "node.updated" }> =>
          event.type === "node.updated" &&
          event.node.id === nodeId &&
          event.node.voice?.status === status,
      ),
      Stream.runHead,
    ),
  );
  yield* Effect.yieldNow;
  const current = (yield* treeChat.getTree(threadId)).nodes.find(
    (node) => node.id === nodeId && node.voice?.status === status,
  );
  if (current !== undefined) {
    yield* Fiber.interrupt(waitFiber);
    return current;
  }
  const event = yield* Fiber.join(waitFiber);
  assert.isTrue(Option.isSome(event));
  return Option.getOrThrow(event).node;
});

it.effect(
  "transcribes Tree Chat voice cards through the shared pipeline using branch ancestor context",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-tree-voice-ctx-" });
        const prompts: Array<string> = [];

        yield* Effect.gen(function* () {
          const treeChat = yield* TreeChatService.TreeChatService;
          const projectId = ProjectId.make("project-tree-voice");
          const threadId = ThreadId.make("thread-tree-voice");
          yield* seedProjectAndThread(projectId, threadId, baseDir);

          const rootVoice = makeTreeVoice(
            "pending-00000000-0000-4000-8000-000000000001-wav",
            "Voice.wav",
          );
          const childVoice = makeTreeVoice(
            "pending-00000000-0000-4000-8000-000000000002-wav",
            "Voice 2.wav",
          );
          yield* writeVoiceFile(rootVoice);
          yield* writeVoiceFile(childVoice);

          const root = yield* treeChat.postUserNode({
            threadId,
            parentIds: [],
            text: "",
            voice: rootVoice,
            clientRequestId: "req-root",
          });
          assert.strictEqual(root.node.voice?.status, "pending");

          const completedRoot = yield* awaitTreeNodeVoiceStatus(
            threadId,
            root.node.id,
            "completed",
          );
          assert.strictEqual(completedRoot.voice?.transcript, "Let us redesign the voice queue.");
          assert.strictEqual(completedRoot.text, "");
          const deltaAfterRoot = yield* treeChat.getTree(threadId, { afterSeq: root.latestSeq });
          assert.isAbove(deltaAfterRoot.latestSeq, root.latestSeq);
          assert.deepStrictEqual(
            deltaAfterRoot.nodes.map((node) => node.id),
            [root.node.id],
          );
          assert.strictEqual(
            deltaAfterRoot.nodes[0]?.voice?.transcript,
            "Let us redesign the voice queue.",
          );

          const sibling = yield* treeChat.postAssistantNode({
            threadId,
            parentIds: [],
            text: "Unrelated sibling branch topic",
          });
          const reply = yield* treeChat.postAssistantNode({
            threadId,
            parentIds: [root.node.id],
            text: "We can share one queue across Chat and Tree Chat.",
          });

          const child = yield* treeChat.postUserNode({
            threadId,
            parentIds: [reply.node.id],
            text: "",
            voice: childVoice,
            clientRequestId: "req-child",
          });
          const completedChild = yield* awaitTreeNodeVoiceStatus(
            threadId,
            child.node.id,
            "completed",
          );
          assert.strictEqual(
            completedChild.voice?.transcript,
            "Sounds good, keep the ancestor context.",
          );

          assert.strictEqual(prompts.length, 2);
          const secondPrompt = prompts[1]!;
          assert.include(secondPrompt, "User: Let us redesign the voice queue.");
          assert.include(
            secondPrompt,
            "Assistant: We can share one queue across Chat and Tree Chat.",
          );
          assert.notInclude(secondPrompt, sibling.node.text);

          const exported = yield* treeChat.exportMarkdown({ threadId });
          assert.include(exported.visibleMarkdown, "Let us redesign the voice queue.");
          assert.include(exported.visibleMarkdown, "Sounds good, keep the ancestor context.");
        }).pipe(
          Effect.provide(
            makeTestLayer("tree-voice-ctx", baseDir, (input) => {
              prompts.push(input.prompt);
              return Effect.succeed(
                prompts.length === 1
                  ? "Let us redesign the voice queue."
                  : "Sounds good, keep the ancestor context.",
              );
            }),
          ),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("marks failed Tree Chat transcriptions and retries through the shared retry RPC", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-tree-voice-retry-" });
      const attemptQueue = yield* Queue.unbounded<number>();
      let attempts = 0;

      yield* Effect.gen(function* () {
        const treeChat = yield* TreeChatService.TreeChatService;
        const voiceService = yield* ChatVoiceTranscriptionService.ChatVoiceTranscriptionService;
        const projectId = ProjectId.make("project-tree-retry");
        const threadId = ThreadId.make("thread-tree-retry");
        yield* seedProjectAndThread(projectId, threadId, baseDir);

        const voice = makeTreeVoice(
          "pending-00000000-0000-4000-8000-000000000003-wav",
          "Voice.wav",
        );
        yield* writeVoiceFile(voice);

        const posted = yield* treeChat.postUserNode({
          threadId,
          parentIds: [],
          text: "",
          voice,
          clientRequestId: "req-retry",
        });

        yield* Queue.take(attemptQueue);
        for (let retry = 0; retry < VOICE_TRANSCRIPTION_MAX_RETRIES; retry += 1) {
          yield* TestClock.adjust(VOICE_TRANSCRIPTION_RETRY_DELAY);
          yield* Queue.take(attemptQueue);
        }

        const failedNode = yield* awaitTreeNodeVoiceStatus(threadId, posted.node.id, "failed");
        assert.strictEqual(failedNode.voice?.status, "failed");

        const retried = yield* voiceService.retryMessage({
          threadId,
          messageId: treeChatVoiceMessageId(posted.node.id),
          attachmentId: posted.node.voice!.attachmentId,
        });
        assert.isTrue(retried.retried);

        const completedNode: TreeChatNode = yield* awaitTreeNodeVoiceStatus(
          threadId,
          posted.node.id,
          "completed",
        );
        assert.strictEqual(completedNode.voice?.transcript, "Recovered on retry.");
        assert.strictEqual(attempts, VOICE_TRANSCRIPTION_MAX_RETRIES + 2);
      }).pipe(
        Effect.provide(
          makeTestLayer("tree-voice-retry", baseDir, () => {
            attempts += 1;
            const current = attempts;
            return Queue.offer(attemptQueue, current).pipe(
              Effect.andThen(
                current <= VOICE_TRANSCRIPTION_MAX_RETRIES + 1
                  ? Effect.fail(
                      new ProviderDriverError({
                        driver: ProviderDriverKind.make("antigravity"),
                        instanceId: antigravityInstanceId,
                        detail: "Temporary failure",
                      }),
                    )
                  : Effect.succeed("Recovered on retry."),
              ),
            );
          }),
        ),
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "recovers pending Tree Chat voice cards on startup through the shared recovery scan",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-tree-voice-recover-" });
        const baseLayer = makeBaseLayer("tree-voice-recover", baseDir);

        yield* Effect.gen(function* () {
          const treeChat = yield* TreeChatService.TreeChatService;
          const projectId = ProjectId.make("project-tree-recover");
          const threadId = ThreadId.make("thread-tree-recover");
          yield* seedProjectAndThread(projectId, threadId, baseDir);

          const voice = makeTreeVoice(
            "pending-00000000-0000-4000-8000-000000000004-wav",
            "Voice.wav",
          );
          yield* writeVoiceFile(voice);

          yield* treeChat.postUserNode({
            threadId,
            parentIds: [],
            text: "Keep the thread run busy",
            clientRequestId: "req-recover-busy",
          });

          const posted = yield* treeChat.postUserNode({
            threadId,
            parentIds: [],
            text: "",
            voice,
            clientRequestId: "req-recover",
          });
          assert.strictEqual(posted.node.voice?.status, "pending");

          const threads = yield* ThreadManagementService.ThreadManagementService;
          const snapshot = yield* threads.getThreadSnapshot(threadId);
          const queuedRun = snapshot.projection.runs.find((run) => run.status === "queued");
          assert.notStrictEqual(queuedRun, undefined);
          yield* threads.dispatch({
            type: "queued-run.cancel",
            commandId: CommandId.make("cmd-cancel-tree-recover"),
            threadId,
            runId: queuedRun!.id,
          });

          yield* Effect.gen(function* () {
            const recovered = yield* awaitTreeNodeVoiceStatus(
              threadId,
              posted.node.id,
              "completed",
            );
            assert.strictEqual(recovered.voice?.transcript, "Recovered after restart.");
          }).pipe(
            Effect.provide(
              ChatVoiceTranscriptionService.layer.pipe(
                Layer.provide(
                  makeProviderInstanceRegistryLayer(() =>
                    Effect.succeed("Recovered after restart."),
                  ),
                ),
              ),
            ),
          );
        }).pipe(Effect.provide(baseLayer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("does not persist an orphan voice card when thread dispatch rejects the turn", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-tree-voice-reject-" });

      yield* Effect.gen(function* () {
        const treeChat = yield* TreeChatService.TreeChatService;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const projectId = ProjectId.make("project-tree-reject");
        const threadId = ThreadId.make("thread-tree-reject");
        yield* seedProjectAndThread(projectId, threadId, baseDir);

        yield* threads.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("cmd-archive-tree-reject"),
          threadId,
        });

        const rejectedVoice = makeTreeVoice(
          "pending-00000000-0000-4000-8000-000000000005-wav",
          "Voice.wav",
        );
        yield* writeVoiceFile(rejectedVoice);

        const failedExit = yield* Effect.exit(
          treeChat.postUserNode({
            threadId,
            parentIds: [],
            text: "",
            voice: rejectedVoice,
            clientRequestId: "req-reject-1",
          }),
        );
        assert.isTrue(failedExit._tag === "Failure");
        assert.deepStrictEqual((yield* treeChat.getTree(threadId)).nodes, []);

        yield* threads.dispatch({
          type: "thread.unarchive",
          commandId: CommandId.make("cmd-unarchive-tree-reject"),
          threadId,
        });

        const retryVoice = makeTreeVoice(
          "pending-00000000-0000-4000-8000-000000000006-wav",
          "Voice.wav",
        );
        yield* writeVoiceFile(retryVoice);
        const posted = yield* treeChat.postUserNode({
          threadId,
          parentIds: [],
          text: "",
          voice: retryVoice,
          clientRequestId: "req-reject-2",
        });
        const completed = yield* awaitTreeNodeVoiceStatus(threadId, posted.node.id, "completed");
        assert.strictEqual(completed.voice?.transcript, "Posted after reopen.");
      }).pipe(
        Effect.provide(
          makeTestLayer("tree-voice-reject", baseDir, () => Effect.succeed("Posted after reopen.")),
        ),
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("rejects non-pending voice attachments including colliding normalized thread ids", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-tree-voice-owner-" });
      const prompts: Array<string> = [];

      yield* Effect.gen(function* () {
        const treeChat = yield* TreeChatService.TreeChatService;
        const projectId = ProjectId.make("project-tree-owner");
        const threadA = ThreadId.make("thread-tree-owner-a");
        const threadB = ThreadId.make("thread-tree-owner-b");
        const threadColliding = ThreadId.make("thread-tree-owner--a");
        yield* seedProjectAndThread(projectId, threadA, baseDir);
        yield* seedProjectAndThread(projectId, threadB, baseDir);
        yield* seedProjectAndThread(projectId, threadColliding, baseDir);

        const foreignVoice = makeTreeVoice(
          "thread-tree-owner-b-00000000-0000-4000-8000-000000000011-wav",
          "Voice.wav",
        );
        yield* writeVoiceFile(foreignVoice);

        const foreignError = yield* Effect.flip(
          treeChat.postUserNode({
            threadId: threadA,
            parentIds: [],
            text: "",
            voice: foreignVoice,
            clientRequestId: "req-foreign-voice",
          }),
        );
        assert.strictEqual(foreignError.code, "invalid_request");

        const collidingPendingVoice = makeTreeVoice(
          "pending-00000000-0000-4000-8000-000000000015-wav",
          "Voice.wav",
        );
        yield* writeVoiceFile(collidingPendingVoice);
        const collidingPosted = yield* treeChat.postUserNode({
          threadId: threadColliding,
          parentIds: [],
          text: "",
          voice: collidingPendingVoice,
          clientRequestId: "req-colliding-source",
        });
        yield* awaitTreeNodeVoiceStatus(threadColliding, collidingPosted.node.id, "completed");

        const collidingError = yield* Effect.flip(
          treeChat.postUserNode({
            threadId: threadA,
            parentIds: [],
            text: "",
            voice: {
              attachmentId: collidingPosted.node.voice!.attachmentId,
              fileName: collidingPosted.node.voice!.fileName,
              mimeType: collidingPosted.node.voice!.mimeType,
              sizeBytes: collidingPosted.node.voice!.sizeBytes,
            },
            clientRequestId: "req-colliding-voice",
          }),
        );
        assert.strictEqual(collidingError.code, "invalid_request");
        assert.deepStrictEqual((yield* treeChat.getTree(threadA)).nodes, []);
        assert.lengthOf(prompts, 1);
      }).pipe(
        Effect.provide(
          makeTestLayer("tree-voice-owner", baseDir, (input) => {
            prompts.push(input.prompt);
            return Effect.succeed("Owned by colliding thread");
          }),
        ),
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "returns the existing voice card on clientRequestId retry after the pending upload is removed, deduplicates repeated parents, and dispatches fresh commands after card deletion",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-tree-voice-idem-" });

        yield* Effect.gen(function* () {
          const treeChat = yield* TreeChatService.TreeChatService;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const config = yield* ServerConfig.ServerConfig;
          const projectId = ProjectId.make("project-tree-idem");
          const threadId = ThreadId.make("thread-tree-idem");
          yield* seedProjectAndThread(projectId, threadId, baseDir);

          const root = yield* treeChat.postAssistantNode({
            threadId,
            parentIds: [],
            text: "Unique parent excerpt",
          });

          const pendingVoice = makeTreeVoice(
            "pending-00000000-0000-4000-8000-000000000012-wav",
            "Voice.wav",
          );
          yield* writeVoiceFile(pendingVoice);

          const first = yield* treeChat.postUserNode({
            threadId,
            parentIds: [root.node.id, root.node.id],
            text: "",
            voice: pendingVoice,
            clientRequestId: "req-idem-voice",
          });
          assert.isDefined(first.node.voice);
          assert.notStrictEqual(first.node.voice?.attachmentId, pendingVoice.attachmentId);
          assert.deepStrictEqual(first.node.parents, [root.node.id]);

          const firstRecords = yield* projectionStore.getThreadRecords(threadId, ["messages"]);
          const firstMessage = firstRecords.messages.find(
            (message) => message.id === treeChatVoiceMessageId(first.node.id),
          );
          assert.isDefined(firstMessage);
          assert.strictEqual(firstMessage!.text.split("Unique parent excerpt").length - 1, 1);

          const pendingPath = resolveAttachmentPath({
            attachmentsDir: config.attachmentsDir,
            attachment: treeVoiceToFileAttachment(pendingVoice),
          });
          assert.isNotNull(pendingPath);
          yield* fs.remove(pendingPath!, { force: true });

          const retry = yield* treeChat.postUserNode({
            threadId,
            parentIds: [root.node.id],
            text: "",
            voice: pendingVoice,
            clientRequestId: "req-idem-voice",
          });
          assert.strictEqual(retry.node.id, first.node.id);
          assert.strictEqual(retry.node.voice?.attachmentId, first.node.voice?.attachmentId);

          yield* treeChat.deleteNodes({
            threadId,
            nodeIds: [first.node.id],
          });
          yield* writeVoiceFile(pendingVoice);

          const reposted = yield* treeChat.postUserNode({
            threadId,
            parentIds: [root.node.id],
            text: "",
            voice: pendingVoice,
            clientRequestId: "req-idem-voice",
          });
          assert.notStrictEqual(reposted.node.id, first.node.id);
          const repostedRecords = yield* projectionStore.getThreadRecords(threadId, ["messages"]);
          const repostedMessage = repostedRecords.messages.find(
            (message) => message.id === treeChatVoiceMessageId(reposted.node.id),
          );
          assert.isDefined(repostedMessage);
          const transcribed = yield* awaitTreeNodeVoiceStatus(
            threadId,
            reposted.node.id,
            "completed",
          );
          assert.strictEqual(transcribed.voice?.transcript, "Idempotent retry");
        }).pipe(
          Effect.provide(
            makeTestLayer("tree-voice-idem", baseDir, () => Effect.succeed("Idempotent retry")),
          ),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "commits cards atomically across post-commit interruption and rolls back aborted writes so retries succeed",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-tree-voice-postfail-" });
        const postCommitReached = yield* Deferred.make<void>();
        const releasePostCommit = yield* Deferred.make<void>();
        let pauseNextAfterCommit = false;

        yield* Effect.gen(function* () {
          const treeChat = yield* TreeChatService.TreeChatService;
          const sql = yield* SqlClient.SqlClient;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const config = yield* ServerConfig.ServerConfig;
          const projectId = ProjectId.make("project-tree-postfail");
          const threadId = ThreadId.make("thread-tree-postfail");
          yield* seedProjectAndThread(projectId, threadId, baseDir);

          const abortedVoice = makeTreeVoice(
            "pending-00000000-0000-4000-8000-000000000013-wav",
            "Voice.wav",
          );
          yield* writeVoiceFile(abortedVoice);
          yield* sql`
            CREATE TEMP TRIGGER abort_tree_voice_insert
            BEFORE INSERT ON orchestration_v2_projection_messages
            BEGIN
              SELECT RAISE(ABORT, 'temporary write failure');
            END
          `.pipe(Effect.orDie);

          const abortedExit = yield* Effect.exit(
            treeChat.postUserNode({
              threadId,
              parentIds: [],
              text: "",
              voice: abortedVoice,
              clientRequestId: "req-aborted-write",
            }),
          );
          yield* sql`DROP TRIGGER abort_tree_voice_insert`.pipe(Effect.orDie);
          assert.strictEqual(abortedExit._tag, "Failure");
          assert.lengthOf((yield* treeChat.getTree(threadId)).nodes, 0);

          const recovered = yield* treeChat.postUserNode({
            threadId,
            parentIds: [],
            text: "",
            voice: abortedVoice,
            clientRequestId: "req-aborted-write",
          });
          assert.isDefined(recovered.node.voice);
          const claimedPath = resolveAttachmentPath({
            attachmentsDir: config.attachmentsDir,
            attachment: treeVoiceToFileAttachment(recovered.node.voice!),
          });
          assert.isNotNull(claimedPath);
          assert.isTrue(yield* fs.exists(claimedPath!));
          const recordsAfterRecover = yield* projectionStore.getThreadRecords(threadId, [
            "messages",
            "runs",
          ]);
          assert.lengthOf(recordsAfterRecover.messages, 1);
          assert.lengthOf(recordsAfterRecover.runs, 1);

          const interruptedVoice = makeTreeVoice(
            "pending-00000000-0000-4000-8000-000000000014-wav",
            "Voice 2.wav",
          );
          yield* writeVoiceFile(interruptedVoice);
          pauseNextAfterCommit = true;
          const interruptedFiber = yield* Effect.forkChild(
            treeChat.postUserNode({
              threadId,
              parentIds: [],
              text: "",
              voice: interruptedVoice,
              clientRequestId: "req-interrupted-send",
            }),
          );
          yield* Deferred.await(postCommitReached);
          interruptedFiber.interruptUnsafe();
          yield* Deferred.succeed(releasePostCommit, undefined);
          yield* Fiber.await(interruptedFiber);

          const nodesAfterInterrupt = (yield* treeChat.getTree(threadId)).nodes;
          assert.lengthOf(nodesAfterInterrupt, 2);
          const committedNode = nodesAfterInterrupt.find((node) => node.id !== recovered.node.id);
          assert.isDefined(committedNode?.voice);
          const committedAudioPath = resolveAttachmentPath({
            attachmentsDir: config.attachmentsDir,
            attachment: treeVoiceToFileAttachment(committedNode!.voice!),
          });
          assert.isNotNull(committedAudioPath);
          assert.isTrue(yield* fs.exists(committedAudioPath!));

          const retriedAfterInterrupt = yield* treeChat.postUserNode({
            threadId,
            parentIds: [],
            text: "",
            voice: interruptedVoice,
            clientRequestId: "req-interrupted-send",
          });
          assert.strictEqual(retriedAfterInterrupt.node.id, committedNode!.id);
          const recordsAfterInterruptRetry = yield* projectionStore.getThreadRecords(threadId, [
            "messages",
            "runs",
          ]);
          assert.lengthOf(recordsAfterInterruptRetry.messages, 2);
          assert.lengthOf(recordsAfterInterruptRetry.runs, 2);
          assert.isTrue(
            recordsAfterInterruptRetry.messages.some(
              (message) => message.id === treeChatVoiceMessageId(retriedAfterInterrupt.node.id),
            ),
          );
        }).pipe(
          Effect.provide(
            makeTestLayer(
              "tree-voice-postfail",
              baseDir,
              () => Effect.succeed("Accepted cleanly"),
              (real) => ({
                ...real,
                dispatchToThread: (input) => {
                  if (!pauseNextAfterCommit) {
                    return real.dispatchToThread(input);
                  }
                  pauseNextAfterCommit = false;
                  return real
                    .dispatchToThread(input)
                    .pipe(
                      Effect.tap(() =>
                        Deferred.succeed(postCommitReached, undefined).pipe(
                          Effect.andThen(Deferred.await(releasePostCommit)),
                        ),
                      ),
                    );
                },
              }),
            ),
          ),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "isolates per-thread locks so slow dispatches on one thread do not block other threads",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-tree-voice-lock-" });
        const sendStarted = yield* Deferred.make<void>();
        const releaseSend = yield* Deferred.make<void>();

        yield* Effect.gen(function* () {
          const treeChat = yield* TreeChatService.TreeChatService;
          const projectId = ProjectId.make("project-tree-lock");
          const threadA = ThreadId.make("thread-tree-lock-a");
          const threadB = ThreadId.make("thread-tree-lock-b");
          yield* seedProjectAndThread(projectId, threadA, baseDir);
          yield* seedProjectAndThread(projectId, threadB, baseDir);

          const slowPostFiber = yield* Effect.forkChild(
            treeChat.postUserNode({
              threadId: threadA,
              parentIds: [],
              text: "Slow send on thread A",
              clientRequestId: "req-slow-a",
            }),
          );

          yield* Deferred.await(sendStarted);

          const otherWrite = yield* treeChat.postAssistantNode({
            threadId: threadB,
            parentIds: [],
            text: "Unblocked write on thread B",
          });
          assert.strictEqual(otherWrite.node.text, "Unblocked write on thread B");

          const snapshotEvent = yield* treeChat.subscribe(threadB).pipe(Stream.runHead);
          assert.isTrue(Option.isSome(snapshotEvent));
          assert.strictEqual(Option.getOrThrow(snapshotEvent).type, "snapshot");

          yield* Deferred.succeed(releaseSend, undefined);
          const postedA = yield* Fiber.join(slowPostFiber);
          assert.strictEqual(postedA.node.text, "Slow send on thread A");
        }).pipe(
          Effect.provide(
            makeTestLayer(
              "tree-voice-lock",
              baseDir,
              () => Effect.succeed("unused"),
              (real) => ({
                ...real,
                dispatchToThread: (input) =>
                  input.threadId === ThreadId.make("thread-tree-lock-a")
                    ? Deferred.succeed(sendStarted, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseSend)),
                        Effect.andThen(real.dispatchToThread(input)),
                      )
                    : real.dispatchToThread(input),
              }),
            ),
          ),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
