import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { silentTriggerMessageId } from "@t3tools/contracts/fork/threadSendOptions";
import {
  type TreeChatDispatchActionInput,
  type TreeChatDispatchActionResult,
  type TreeChatEditUserNodeInput,
  TreeChatError,
  type TreeChatNode,
  type TreeChatPostUserNodeInput,
  type TreeChatPostUserNodeResult,
  type TreeChatReactionEmoji,
  type TreeChatSnapshot,
  type TreeChatVoiceAttachment,
  type TreeNodeId,
} from "@t3tools/contracts/fork/treeChat";
import type { ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import {
  treeChatVoiceMessageId,
  treeVoiceToFileAttachment,
} from "@t3tools/shared/fork/voiceTranscription";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as AttachmentClaims from "../../orchestration-v2/AttachmentClaims.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import { forkParked } from "../../serverActivation.ts";
import {
  canForwardFyiToThread,
  forwardFyi,
  FyiForwardCommand,
} from "../threadSend/fyiForwarder.ts";
import { getPrunedWorkerRecordForService } from "../workerThreadPrune/sealedWorkerThreads.ts";
import {
  formatTreeChatUserEditPrompt,
  formatTreeChatUserReactionFyi,
  formatTreeChatUserTriggerPrompt,
  resolveTreeChatActionPrompt,
} from "./treeChatPrompts.ts";
import * as TreeChatStore from "./TreeChatStore.ts";

const REACTION_FYI_QUEUE_CAPACITY = 64;
const REACTION_FYI_CONCURRENCY = 4;

interface ReactionFyiJob {
  readonly shell: OrchestrationV2ThreadShell;
  readonly node: TreeChatNode;
  readonly emoji: TreeChatReactionEmoji;
  readonly active: boolean;
  readonly fyiForwardCommand: string;
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
}

interface UserDispatchContext {
  readonly store: TreeChatStore.TreeChatStore;
  readonly threadLocks: KeyedLock.KeyedLock<ThreadId>;
  readonly assertEnabled: Effect.Effect<void, TreeChatError>;
  readonly newNodeId: Effect.Effect<TreeNodeId>;
  readonly readThreadShell: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadShell | null, TreeChatError>;
  readonly requireActiveThreadShell: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadShell, TreeChatError>;
  readonly getTree: (threadId: ThreadId) => Effect.Effect<TreeChatSnapshot, TreeChatError>;
  readonly publishNode: (
    type: "node.added" | "node.updated",
    written: TreeChatStore.TreeChatNodeWrite,
  ) => Effect.Effect<void>;
}

const internalError = (message: string) => new TreeChatError({ code: "internal", message });
const nodeResult = ({ node, latestSeq }: TreeChatStore.TreeChatNodeWrite) => ({ node, latestSeq });
const sendCommandIds = (nodeId: TreeNodeId) => ({
  launch: CommandId.make(`fork:tree-chat:launch:${nodeId}`),
  post: CommandId.make(`fork:tree-chat:post:${nodeId}`),
});

export const makeTreeChatUserDispatch = Effect.fn("TreeChatUserDispatch.make")(function* (
  ctx: UserDispatchContext,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const documentText = yield* DocumentText.DocumentText;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const random = yield* SecureRandom.SecureRandom;
  const processRunner = Option.getOrUndefined(
    yield* Effect.serviceOption(ProcessRunner.ProcessRunner),
  );
  const providerRegistry = Option.getOrUndefined(
    yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
  );
  const threadLaunch = Option.getOrUndefined(
    yield* Effect.serviceOption(ThreadLaunchService.ThreadLaunchService),
  );
  const bootFyiForwardCommand = yield* FyiForwardCommand;
  const requestLocks = yield* KeyedLock.make<string>();
  const fyiQueue = yield* Queue.sliding<ReactionFyiJob>(REACTION_FYI_QUEUE_CAPACITY);

  const runReactionFyi = Effect.fn("TreeChatUserDispatch.runReactionFyi")(function* (
    job: ReactionFyiJob,
  ) {
    if (processRunner === undefined) return;
    const driverKind =
      providerRegistry === undefined || job.shell.providerInstanceId === undefined
        ? undefined
        : yield* providerRegistry.getProviders.pipe(
            Effect.map(
              (ps) => ps.find((p) => p.instanceId === job.shell.providerInstanceId)?.driver,
            ),
            Effect.orElseSucceed(() => undefined),
          );
    yield* forwardFyi({
      baseDir: serverConfig.baseDir,
      processRunner,
      threadId: job.shell.id,
      link: "",
      ...(driverKind === undefined ? {} : { driverKind }),
      messageId: silentTriggerMessageId(
        MessageId.make(`tree-chat-react:${job.node.id}:${yield* random.uuidV4()}`),
      ),
      message: formatTreeChatUserReactionFyi(job),
      hasFallbackReceipt: () => Effect.succeed(false),
    }).pipe(
      Effect.provideService(FyiForwardCommand, job.fyiForwardCommand),
      Effect.provideService(HostProcess.Environment, job.hostEnv),
    );
  });

  yield* forkParked(
    Stream.fromQueue(fyiQueue).pipe(
      Stream.mapEffect((job) => runReactionFyi(job).pipe(Effect.ignore), {
        concurrency: REACTION_FYI_CONCURRENCY,
      }),
      Stream.runDrain,
    ),
  );

  const enqueueReactionFyi = Effect.fn("TreeChatUserDispatch.enqueueReactionFyi")(
    function* (input: {
      readonly shell: OrchestrationV2ThreadShell;
      readonly node: TreeChatNode;
      readonly emoji: TreeChatReactionEmoji;
      readonly active: boolean;
    }) {
      const fyiForwardCommand = (yield* FyiForwardCommand) ?? bootFyiForwardCommand;
      if (processRunner === undefined || fyiForwardCommand === undefined) return;
      const isPrunedWorker =
        (yield* getPrunedWorkerRecordForService(threadManagement, input.shell.id)) !== null;
      if (!canForwardFyiToThread(input.shell, isPrunedWorker)) return;
      yield* Queue.offer(fyiQueue, {
        ...input,
        fyiForwardCommand,
        hostEnv: yield* HostProcess.Environment,
      });
    },
  );

  const triggerAgent = (
    shell: OrchestrationV2ThreadShell,
    trigger: {
      readonly commandId: CommandId;
      readonly messageId: MessageId;
      readonly text: string;
      readonly attachments?: ReadonlyArray<ChatFileAttachment>;
    },
  ) =>
    threadManagement.dispatchToThread({
      projectId: shell.projectId,
      threadId: shell.id,
      attachments: [],
      ...trigger,
      mode: "auto",
      createdBy: "user",
      creationSource: "web",
    });

  const loadNodes = (threadId: ThreadId, ids: ReadonlyArray<TreeNodeId>) =>
    ctx.store
      .getNodesByIds(threadId, ids)
      .pipe(Effect.map((nodes) => ids.flatMap((id) => nodes.find((n) => n.id === id) ?? [])));

  // Reads the store directly: failed reads must never be treated as "not accepted" before rollback.
  const isAccepted = (commandId: CommandId) =>
    receipts
      .getByCommandId(commandId)
      .pipe(Effect.map(Option.exists((r) => r.status === "accepted")));

  const publishFreshLocked = (
    type: "node.added" | "node.updated",
    fallback: TreeChatStore.TreeChatNodeWrite,
  ) =>
    ctx.threadLocks.withLock(
      fallback.node.threadId,
      ctx.store.readCurrentNodeWrite(fallback.node.threadId, fallback.node.id).pipe(
        Effect.orElseSucceed(() => fallback),
        Effect.flatMap((fresh) => ctx.publishNode(type, fresh ?? fallback)),
        Effect.uninterruptible,
      ),
    );

  const claimVoice = Effect.fn("TreeChatUserDispatch.claimVoice")(function* (
    threadId: ThreadId,
    inputVoice: TreeChatVoiceAttachment,
  ) {
    const requested = treeVoiceToFileAttachment(inputVoice);
    if (voiceMessageDuration(requested) === null) {
      return yield* TreeChatStore.treeChatInvalid(
        "Tree Chat voice card requires a valid recorded WAV attachment.",
      );
    }
    if (!AttachmentClaims.attachmentIsPendingUpload(requested)) {
      return yield* TreeChatStore.treeChatInvalid(
        "Tree Chat voice attachment must be a pending upload.",
      );
    }
    const claimed = yield* AttachmentClaims.claimPendingAttachments({
      threadId,
      attachments: [requested],
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(ServerConfig.ServerConfig, serverConfig),
      Effect.provideService(DocumentText.DocumentText, documentText),
      Effect.mapError((error) => TreeChatStore.treeChatInvalid(error.message)),
    );
    const r = claimed.attachments[0] ?? requested;
    return {
      voice: {
        attachmentId: r.id,
        fileName: r.name,
        mimeType: r.mimeType,
        sizeBytes: r.sizeBytes,
      } satisfies TreeChatVoiceAttachment,
      claimedPaths: claimed.claimedPaths,
    };
  });

  const sendUserNode = Effect.fn("TreeChatUserDispatch.sendUserNode")(function* (
    node: TreeChatNode,
    shell: OrchestrationV2ThreadShell | null,
    createThread: TreeChatPostUserNodeInput["createThread"],
  ) {
    const { launch, post } = sendCommandIds(node.id);
    const messageId = treeChatVoiceMessageId(node.id);
    const launchAccepted = shell !== null && (yield* isAccepted(launch));
    if (launchAccepted) {
      if (threadLaunch === undefined) return;
      if (createThread === undefined) {
        const { runs } = yield* threadManagement.getThreadRecords(node.threadId, ["runs"], {
          runStatuses: ["preparing"],
        });
        const preparingRun = runs.find((run) => run.userMessageId === messageId);
        if (preparingRun !== undefined) {
          yield* threadLaunch.prepareRun({
            commandId: launch,
            threadId: node.threadId,
            runId: preparingRun.id,
          });
        }
        return;
      }
    }
    const parentNodes = yield* loadNodes(node.threadId, node.parents);
    const [editedFromNode] =
      node.editedFromId === null ? [] : yield* loadNodes(node.threadId, [node.editedFromId]);
    const message = {
      messageId,
      text: formatTreeChatUserTriggerPrompt({ node, parentNodes, editedFromNode }),
      attachments: node.voice === undefined ? [] : [treeVoiceToFileAttachment(node.voice)],
    };
    if (shell !== null && !launchAccepted) {
      return yield* triggerAgent(shell, { commandId: post, ...message });
    }
    if (createThread === undefined || threadLaunch === undefined) {
      return yield* TreeChatStore.treeChatNotFound(`Thread ${node.threadId} was not found.`);
    }
    return yield* threadLaunch.launch({
      commandId: launch,
      threadId: node.threadId,
      projectId: createThread.projectId,
      title: createThread.title,
      generateTitle: true,
      modelSelection: createThread.modelSelection,
      runtimeMode: createThread.runtimeMode,
      interactionMode: createThread.interactionMode,
      ...(createThread.group === undefined ? {} : { group: createThread.group }),
      workspaceStrategy: {
        ...(createThread.worktreePath === null
          ? { type: "root" as const }
          : { type: "existing_worktree" as const, worktreePath: createThread.worktreePath }),
        ...(createThread.branch === null ? {} : { branch: createThread.branch }),
      },
      initialMessage: message,
      createdBy: "user",
      creationSource: "web",
    });
  });

  const postUserNode = Effect.fn("TreeChatUserDispatch.postUserNode")(function* (
    input: TreeChatPostUserNodeInput,
  ): Effect.fn.Return<TreeChatPostUserNodeResult, TreeChatError> {
    yield* ctx.assertEnabled;
    const { threadId, clientRequestId } = input;
    if (input.text.trim().length === 0 && input.voice === undefined) {
      return yield* TreeChatStore.treeChatInvalid("Tree Chat card text cannot be empty.");
    }
    return yield* requestLocks.withLock(
      `post:${threadId}:${clientRequestId}`,
      Effect.gen(function* () {
        const shell = yield* ctx.readThreadShell(threadId);
        if (shell === null) {
          if (input.createThread === undefined || threadLaunch === undefined) {
            return yield* TreeChatStore.treeChatNotFound(`Thread ${threadId} was not found.`);
          }
          if (input.parentIds.length > 0 || (input.editedFromId ?? null) !== null) {
            return yield* TreeChatStore.treeChatInvalid(
              "Creating a thread from Tree Chat requires a new root card.",
            );
          }
        }
        // Keep the initial duplicate lookup so retries never roll back a previously stored card.
        const existing = yield* ctx.store.findNodeByClientRequestId(threadId, clientRequestId);
        let written: TreeChatStore.TreeChatNodeWrite;
        let isNew = false;
        let releaseClaim: Effect.Effect<void> = Effect.void;
        if (existing !== null) {
          written = existing;
        } else {
          const claim =
            input.voice === undefined ? undefined : yield* claimVoice(threadId, input.voice);
          releaseClaim = AttachmentClaims.releaseClaimedAttachments(claim?.claimedPaths ?? []).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
          );
          written = yield* ctx.threadLocks.withLock(
            threadId,
            Effect.gen(function* () {
              const inserted = yield* ctx.store.insertNode({
                id: yield* ctx.newNodeId,
                threadId,
                parents: input.parentIds,
                role: "user",
                text: input.text.trim(),
                quote: input.quote ?? null,
                sourceRunId: null,
                editedFromId: input.editedFromId ?? null,
                createdAt: DateTime.formatIso(yield* DateTime.now),
                clientRequestId,
                voice: claim?.voice,
              });
              if (!inserted.changed) yield* releaseClaim;
              return inserted;
            }).pipe(
              Effect.onError(() => releaseClaim),
              Effect.uninterruptible,
            ),
          );
          isNew = written.changed;
        }

        const { launch, post } = sendCommandIds(written.node.id);
        yield* sendUserNode(written.node, shell, input.createThread).pipe(
          Effect.onExit((exit) => {
            if (!isNew) return Effect.void;
            if (Exit.isSuccess(exit)) return publishFreshLocked("node.added", written);
            return Effect.gen(function* () {
              const maybeSent = yield* Effect.forEach([launch, post], isAccepted).pipe(
                Effect.map((accepted) => accepted.includes(true)),
                Effect.orElseSucceed(() => true),
              );
              if (maybeSent) return yield* publishFreshLocked("node.added", written);
              yield* ctx.threadLocks.withLock(
                threadId,
                ctx.store
                  .deleteNodes({ threadId, nodeIds: [written.node.id] })
                  .pipe(Effect.andThen(releaseClaim), Effect.uninterruptible),
              );
            }).pipe(Effect.uninterruptible, Effect.ignore);
          }),
          Effect.mapError((error) =>
            internalError(`Failed to send Tree Chat card: ${error.message}`),
          ),
        );
        return nodeResult(written);
      }),
    );
  });

  const editUserNode = Effect.fn("TreeChatUserDispatch.editUserNode")(function* (
    input: TreeChatEditUserNodeInput,
  ): Effect.fn.Return<TreeChatPostUserNodeResult, TreeChatError> {
    yield* ctx.assertEnabled;
    const { threadId, nodeId, clientRequestId } = input;
    return yield* requestLocks.withLock(
      `edit:${threadId}:${nodeId}`,
      Effect.gen(function* () {
        const shell = yield* ctx.requireActiveThreadShell(threadId);
        const updated = yield* ctx.threadLocks.withLock(
          threadId,
          ctx.store.updateUserNode(input).pipe(Effect.uninterruptible),
        );
        if (!updated.changed) return nodeResult(updated);
        const { node } = updated;
        const commandId = CommandId.make(`fork:tree-chat:edit:${threadId}:${clientRequestId}`);
        let keptSaved = false;
        yield* loadNodes(threadId, node.parents).pipe(
          Effect.flatMap((parentNodes) =>
            triggerAgent(shell, {
              commandId,
              messageId: silentTriggerMessageId(
                MessageId.make(`tree-chat-edit:${node.id}:${clientRequestId}`),
              ),
              text: formatTreeChatUserEditPrompt({
                node,
                parentNodes,
                previousText: updated.previousText,
              }),
            }),
          ),
          Effect.onExit((exit) => {
            if (Exit.isSuccess(exit)) return publishFreshLocked("node.updated", updated);
            return Effect.gen(function* () {
              const maybeSent = yield* isAccepted(commandId).pipe(Effect.orElseSucceed(() => true));
              if (!maybeSent) {
                const rolledBack = yield* ctx.threadLocks.withLock(
                  threadId,
                  ctx.store
                    .restoreUserNodeText(
                      threadId,
                      node.id,
                      node.text,
                      updated.previousText,
                      updated.previousUpdatedSeq,
                    )
                    .pipe(
                      Effect.as(true),
                      Effect.orElseSucceed(() => false),
                      Effect.uninterruptible,
                    ),
                );
                if (rolledBack) return;
              }
              keptSaved = true;
              yield* publishFreshLocked("node.updated", updated);
            }).pipe(Effect.uninterruptible, Effect.ignore);
          }),
          Effect.mapError((error) =>
            internalError(
              keptSaved
                ? `Saved card ${node.id}, but failed to trigger agent: ${error.message}`
                : `Failed to edit Tree Chat card: ${error.message}`,
            ),
          ),
        );
        return nodeResult(updated);
      }),
    );
  });

  const dispatchAction = Effect.fn("TreeChatUserDispatch.dispatchAction")(function* (
    input: TreeChatDispatchActionInput,
  ): Effect.fn.Return<TreeChatDispatchActionResult, TreeChatError> {
    yield* ctx.assertEnabled;
    const shell = yield* ctx.requireActiveThreadShell(input.threadId);
    const text = yield* resolveTreeChatActionPrompt(
      input,
      (yield* ctx.getTree(input.threadId)).nodes,
    );
    yield* triggerAgent(shell, {
      commandId: CommandId.make(
        `fork:tree-chat:action:${input.action}:${input.threadId}:${input.clientRequestId}`,
      ),
      messageId: silentTriggerMessageId(
        MessageId.make(`tree-chat-action:${input.action}:${input.clientRequestId}`),
      ),
      text,
    }).pipe(
      Effect.mapError((error) =>
        internalError(`Failed to trigger assistant for ${input.action}: ${error.message}`),
      ),
    );
    return { ok: true as const, action: input.action, nodeId: input.nodeId ?? null };
  });

  return { postUserNode, editUserNode, dispatchAction, enqueueReactionFyi };
});
