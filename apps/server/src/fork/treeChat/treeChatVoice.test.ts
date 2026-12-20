import { NodeServices } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  CommandId,
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type TreeChatNode,
  type TreeChatStreamEvent,
  type TreeChatVoiceAttachment,
  type TreeNodeId,
} from "@t3tools/contracts";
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
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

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

const wavBytes = encodeSpeechWav(new Float32Array(1_600));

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
  decorateOrchestrator?: (
    orchestrator: Orchestrator.OrchestratorV2["Service"],
  ) => Orchestrator.OrchestratorV2["Service"],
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
  const orchestratorLayer =
    decorateOrchestrator === undefined
      ? coreLayer
      : Layer.effect(
          Orchestrator.OrchestratorV2,
          Effect.map(Orchestrator.OrchestratorV2, decorateOrchestrator),
        ).pipe(Layer.provideMerge(coreLayer));
  const threadManagementLayer = ThreadManagementService.layer.pipe(
    Layer.provideMerge(orchestratorLayer),
  );
  return TreeChatService.layerWithOptions({ isEnabled: () => true }).pipe(
    Layer.provideMerge(threadManagementLayer),
  );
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
        assert.strictEqual(attempts, 2);
      }).pipe(
        Effect.provide(
          makeTestLayer("tree-voice-retry", baseDir, () => {
            attempts += 1;
            if (attempts === 1) {
              return Effect.fail(
                new ProviderDriverError({
                  driver: ProviderDriverKind.make("antigravity"),
                  instanceId: antigravityInstanceId,
                  detail: "Temporary failure",
                }),
              );
            }
            return Effect.succeed("Recovered on retry.");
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

it.effect(
  "rejects cross-thread voice attachments and replays clientRequestId after pending release",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-tree-voice-guard-" });

        yield* Effect.gen(function* () {
          const treeChat = yield* TreeChatService.TreeChatService;
          const config = yield* ServerConfig.ServerConfig;
          const projectId = ProjectId.make("project-tree-guard");
          const threadId = ThreadId.make("thread-tree-guard");
          yield* seedProjectAndThread(projectId, threadId, baseDir);

          const foreignVoice = makeTreeVoice(
            "other-thread-00000000-0000-4000-8000-000000000007-wav",
            "Voice.wav",
          );
          yield* writeVoiceFile(foreignVoice);
          const foreignExit = yield* Effect.exit(
            treeChat.postUserNode({
              threadId,
              parentIds: [],
              text: "",
              voice: foreignVoice,
              clientRequestId: "req-foreign-1",
            }),
          );
          assert.isTrue(foreignExit._tag === "Failure");

          const pendingVoice = makeTreeVoice(
            "pending-00000000-0000-4000-8000-000000000008-wav",
            "Voice.wav",
          );
          yield* writeVoiceFile(pendingVoice);
          const created = yield* treeChat.postUserNode({
            threadId,
            parentIds: [],
            text: "",
            voice: pendingVoice,
            clientRequestId: "req-pending-replay",
          });
          const pendingPath = resolveAttachmentPath({
            attachmentsDir: config.attachmentsDir,
            attachment: treeVoiceToFileAttachment(pendingVoice),
          });
          assert.isNotNull(pendingPath);
          yield* fs.remove(pendingPath, { force: true });

          const replayed = yield* treeChat.postUserNode({
            threadId,
            parentIds: [],
            text: "",
            voice: pendingVoice,
            clientRequestId: "req-pending-replay",
          });
          assert.strictEqual(replayed.node.id, created.node.id);
        }).pipe(
          Effect.provide(
            makeTestLayer("tree-voice-guard", baseDir, () => Effect.succeed("Guarded voice.")),
          ),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "rolls back unaccepted sends including rejected receipts and preserves accepted cards even when receipt reads fail",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        for (const stage of ["before", "archive-race", "after"] as const) {
          const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: `t3-tree-voice-${stage}-` });
          let failOnce = true;
          let sqlRef: SqlClient.SqlClient | undefined;
          let tablesOffline = false;
          const threadId = ThreadId.make(`thread-stage-${stage}`);
          const layer = makeBaseLayer(`tree-stage-${stage}`, baseDir, (orig) => ({
            ...orig,
            dispatch: (command) =>
              Effect.gen(function* () {
                if (
                  stage === "archive-race" &&
                  failOnce &&
                  command.type === "message.dispatch" &&
                  command.threadId === threadId
                ) {
                  failOnce = false;
                  yield* orig.dispatch({
                    type: "thread.archive",
                    threadId,
                    commandId: CommandId.make("cmd-archive-race"),
                  });
                }
                return yield* orig.dispatch(command);
              }),
            getThreadRecords: (id, fields, filter) =>
              Effect.gen(function* () {
                if (
                  stage === "before" &&
                  failOnce &&
                  id === threadId &&
                  fields.join(",") === "runs,providerTurns"
                ) {
                  failOnce = false;
                  return yield* new Orchestrator.OrchestratorProjectionError({
                    threadId: id,
                    cause: new Error("injected before failure"),
                  });
                }
                if (stage === "after" && failOnce && filter?.runForMessageId !== undefined) {
                  failOnce = false;
                  tablesOffline = true;
                  yield* sqlRef!`ALTER TABLE orchestration_v2_projection_messages RENAME TO offline_messages`.pipe(
                    Effect.orDie,
                  );
                  yield* sqlRef!`ALTER TABLE orchestration_command_receipts RENAME TO offline_receipts`.pipe(
                    Effect.orDie,
                  );
                }
                return yield* orig.getThreadRecords(id, fields, filter);
              }),
          }));
          yield* Effect.gen(function* () {
            sqlRef = yield* SqlClient.SqlClient;
            const treeChat = yield* TreeChatService.TreeChatService;
            const projections = yield* ProjectionStore.ProjectionStoreV2;
            const threads = yield* ThreadManagementService.ThreadManagementService;
            const config = yield* ServerConfig.ServerConfig;
            yield* seedProjectAndThread(ProjectId.make(`project-${stage}`), threadId, baseDir);
            const suffix = stage === "before" ? "1" : stage === "archive-race" ? "2" : "3";
            const voice = makeTreeVoice(`pending-00000000-0000-4000-8000-00000000001${suffix}-wav`);
            yield* writeVoiceFile(voice);
            const req = {
              threadId,
              parentIds: [] as ReadonlyArray<TreeNodeId>,
              text: "retry check",
              voice,
              clientRequestId: "req-stage-retry",
            };
            const firstExit = yield* Effect.exit(treeChat.postUserNode(req));
            assert.strictEqual(firstExit._tag, "Failure");
            if (tablesOffline) {
              yield* sqlRef`ALTER TABLE offline_messages RENAME TO orchestration_v2_projection_messages`;
              yield* sqlRef`ALTER TABLE offline_receipts RENAME TO orchestration_command_receipts`;
            }
            if (stage === "archive-race") {
              assert.deepStrictEqual((yield* treeChat.getTree(threadId)).nodes, []);
              yield* threads.dispatch({
                type: "thread.unarchive",
                threadId,
                commandId: CommandId.make("cmd-unarchive-race"),
              });
              const sameRetryExit = yield* Effect.exit(treeChat.postUserNode(req));
              assert.strictEqual(sameRetryExit._tag, "Failure");
              assert.deepStrictEqual((yield* treeChat.getTree(threadId)).nodes, []);
              return;
            }
            if (stage === "before") {
              assert.deepStrictEqual((yield* treeChat.getTree(threadId)).nodes, []);
            } else {
              const pendingPath = resolveAttachmentPath({
                attachmentsDir: config.attachmentsDir,
                attachment: treeVoiceToFileAttachment(voice),
              });
              assert.isNotNull(pendingPath);
              yield* fs.remove(pendingPath, { force: true });
            }
            const retry = yield* treeChat.postUserNode(req);
            const { messages, runs } = yield* projections.getThreadRecords(threadId, [
              "messages",
              "runs",
            ]);
            assert.strictEqual(messages.length, 1);
            assert.strictEqual(runs.length, 1);
            assert.strictEqual(retry.node.voice?.attachmentId, messages[0]?.attachments[0]?.id);
          }).pipe(Effect.provide(layer));
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "delivers voice transcript updates to another thread while one thread send is in flight",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-tree-voice-cross-" });
        const threadA = ThreadId.make("thread-cross-a");
        const threadB = ThreadId.make("thread-cross-b");
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let blockA = false;
        const layer = makeBaseLayer("tree-cross-transcript", baseDir, (orig) => ({
          ...orig,
          getThreadRecords: (id, fields, filter) =>
            Effect.gen(function* () {
              if (blockA && id === threadA && fields.join(",") === "runs,providerTurns") {
                blockA = false;
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
              }
              return yield* orig.getThreadRecords(id, fields, filter);
            }),
        }));
        yield* Effect.gen(function* () {
          const treeChat = yield* TreeChatService.TreeChatService;
          const threads = yield* ThreadManagementService.ThreadManagementService;
          yield* seedProjectAndThread(ProjectId.make("project-cross-a"), threadA, baseDir);
          yield* seedProjectAndThread(ProjectId.make("project-cross-b"), threadB, baseDir);
          const voiceA = makeTreeVoice("pending-00000000-0000-4000-8000-000000000021-wav");
          const voiceB = makeTreeVoice("pending-00000000-0000-4000-8000-000000000022-wav");
          yield* writeVoiceFile(voiceA);
          yield* writeVoiceFile(voiceB);
          const cardA = yield* treeChat.postUserNode({
            threadId: threadA,
            parentIds: [],
            text: "",
            voice: voiceA,
            clientRequestId: "req-cross-a",
          });
          const cardB = yield* treeChat.postUserNode({
            threadId: threadB,
            parentIds: [],
            text: "",
            voice: voiceB,
            clientRequestId: "req-cross-b",
          });
          const ready = yield* Deferred.make<void>();
          const receivedB = yield* Deferred.make<void>();
          const listener = yield* Effect.forkChild(
            treeChat
              .subscribe(threadB)
              .pipe(
                Stream.runForEach((event) =>
                  event.type === "snapshot"
                    ? Deferred.succeed(ready, undefined)
                    : event.type === "node.updated" && event.node.voice?.status === "completed"
                      ? Deferred.succeed(receivedB, undefined)
                      : Effect.void,
                ),
              ),
          );
          yield* Deferred.await(ready);
          blockA = true;
          const slowA = yield* Effect.forkChild(
            treeChat.postUserNode({
              threadId: threadA,
              parentIds: [],
              text: "slow send",
              clientRequestId: "req-cross-slow",
            }),
          );
          yield* Deferred.await(entered);
          yield* threads.dispatch({
            type: "thread.voice-transcript.apply",
            threadId: threadA,
            commandId: CommandId.make("cmd-cross-apply-a"),
            messageId: treeChatVoiceMessageId(cardA.node.id),
            attachmentId: cardA.node.voice!.attachmentId,
            outcome: { status: "completed", transcript: "A transcript" },
          });
          yield* threads.dispatch({
            type: "thread.voice-transcript.apply",
            threadId: threadB,
            commandId: CommandId.make("cmd-cross-apply-b"),
            messageId: treeChatVoiceMessageId(cardB.node.id),
            attachmentId: cardB.node.voice!.attachmentId,
            outcome: { status: "completed", transcript: "B transcript" },
          });
          yield* Deferred.await(receivedB);
          assert.isFalse(yield* Deferred.isDone(release));
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(slowA);
          yield* Fiber.interrupt(listener);
        }).pipe(Effect.provide(layer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
