import {
  collectExclusiveSubtreeIds,
  projectVisibleTreeChatNodes,
} from "@t3tools/contracts/fork/treeChatTopology";
import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { silentTriggerMessageId } from "@t3tools/contracts/fork/threadSendOptions";
import type {
  TreeChatNode,
  TreeChatPostUserNodeInput,
  TreeChatVoiceAttachment,
  TreeNodeId,
} from "@t3tools/contracts/fork/treeChat";
import type { ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import {
  treeChatVoiceMessageId,
  treeVoiceToFileAttachment,
} from "@t3tools/shared/fork/voiceTranscription";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import * as AttachmentClaims from "../../orchestration-v2/AttachmentClaims.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import { FyiForwardCommand } from "../threadSend/fyiForwardCommand.ts";
import { canForwardFyiToThread, forwardFyi } from "../threadSend/fyiForwarder.ts";
import {
  formatTreeChatActionPrompt,
  formatTreeChatUserEditPrompt,
  formatTreeChatUserReactionFyi,
  formatTreeChatUserTriggerPrompt,
} from "./treeChatPrompts.ts";
import type { TreeChatServiceShape } from "./TreeChatService.ts";
import * as TreeChatStore from "./TreeChatStore.ts";
import { internalError, nodeResult, type TreeChatThreads } from "./TreeChatThread.ts";

export const make = Effect.fn("TreeChatService.makeUserDispatch")(function* ({
  assertEnabled,
  readThreadShell,
  requireActiveThreadShell,
  getTree,
  newNodeId,
  publishNode,
  writeNode,
}: TreeChatThreads) {
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const random = yield* SecureRandom.SecureRandom;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const documentText = yield* DocumentText.DocumentText;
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

  const loadNodes = Effect.fn("TreeChatService.loadNodes")(function* (
    threadId: ThreadId,
    ids: ReadonlyArray<TreeNodeId>,
  ) {
    const nodes = yield* TreeChatStore.getTreeChatNodesByIds(sql, threadId, ids);
    return ids.flatMap((id) => nodes.find((node) => node.id === id) ?? []);
  });

  const claimTreeVoiceAttachment = Effect.fn("TreeChatService.claimTreeVoiceAttachment")(function* (
    threadId: ThreadId,
    inputVoice: TreeChatVoiceAttachment,
  ) {
    const requestedAttachment = treeVoiceToFileAttachment(inputVoice);
    if (voiceMessageDuration(requestedAttachment) === null) {
      return yield* TreeChatStore.treeChatInvalid(
        "Tree Chat voice card requires a valid voice recording attachment.",
      );
    }
    if (!AttachmentClaims.attachmentIsPendingUpload(requestedAttachment)) {
      return yield* TreeChatStore.treeChatInvalid(
        "Tree Chat voice attachment must be a pending upload.",
      );
    }
    const claimed = yield* AttachmentClaims.claimPendingAttachments({
      threadId,
      attachments: [requestedAttachment],
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(ServerConfig.ServerConfig, serverConfig),
      Effect.provideService(DocumentText.DocumentText, documentText),
      Effect.mapError((error) => TreeChatStore.treeChatInvalid(error.message)),
    );
    const resolved = claimed.attachments[0] ?? requestedAttachment;
    return {
      voice: {
        attachmentId: resolved.id,
        fileName: resolved.name,
        mimeType: resolved.mimeType,
        sizeBytes: resolved.sizeBytes,
      } satisfies TreeChatVoiceAttachment,
      claimedPaths: claimed.claimedPaths,
    };
  });

  // A card's command ids come from the card, so sending it again replays the first send.
  const sendCommandIds = (nodeId: TreeNodeId) => ({
    launch: CommandId.make(`fork:tree-chat:launch:${nodeId}`),
    post: CommandId.make(`fork:tree-chat:post:${nodeId}`),
  });

  // Reads the store because `ThreadManagementService.hasAcceptedReceipt` reports a failed read as
  // "not accepted", and a card and its voice file are deleted on this answer.
  const isAccepted = (commandId: CommandId) =>
    receipts
      .getByCommandId(commandId)
      .pipe(Effect.map(Option.exists((receipt) => receipt.status === "accepted")));

  const mayHaveBeenSent = (...commandIds: CommandId[]) =>
    Effect.forEach(commandIds, isAccepted).pipe(
      Effect.map((accepted) => accepted.includes(true)),
      Effect.orElseSucceed(() => true),
    );

  const sendUserNode = Effect.fn("TreeChatService.sendUserNode")(function* (
    node: TreeChatNode,
    shell: OrchestrationV2ThreadShell | null,
    createThread: TreeChatPostUserNodeInput["createThread"],
  ) {
    const commandIds = sendCommandIds(node.id);
    const messageId = treeChatVoiceMessageId(node.id);
    const launchAccepted = shell !== null && (yield* isAccepted(commandIds.launch));
    if (launchAccepted) {
      if (threadLaunch === undefined) return;
      if (createThread === undefined) {
        const { runs } = yield* threadManagement.getThreadRecords(node.threadId, ["runs"], {
          runStatuses: ["preparing"],
        });
        const preparingRun = runs.find((run) => run.userMessageId === messageId);
        if (preparingRun !== undefined) {
          yield* threadLaunch.prepareRun({
            commandId: commandIds.launch,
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
      return yield* triggerAgent(shell, { commandId: commandIds.post, ...message });
    }
    if (createThread === undefined || threadLaunch === undefined) {
      return yield* TreeChatStore.treeChatNotFound(`Thread ${node.threadId} was not found.`);
    }
    return yield* threadLaunch.launch({
      commandId: commandIds.launch,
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

  const insertUserNode = Effect.fn("TreeChatService.insertUserNode")(function* (
    input: TreeChatPostUserNodeInput,
  ) {
    const claim =
      input.voice === undefined
        ? undefined
        : yield* claimTreeVoiceAttachment(input.threadId, input.voice);
    const releaseClaim = AttachmentClaims.releaseClaimedAttachments(claim?.claimedPaths ?? []).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
    );
    const written = yield* TreeChatStore.insertTreeChatNode(sql, {
      id: yield* newNodeId,
      threadId: input.threadId,
      parents: input.parentIds,
      role: "user",
      text: input.text.trim(),
      quote: input.quote ?? null,
      sourceRunId: null,
      editedFromId: input.editedFromId ?? null,
      createdAt: DateTime.formatIso(yield* DateTime.now),
      clientRequestId: input.clientRequestId,
      voice: claim?.voice,
    }).pipe(Effect.onError(() => releaseClaim));
    const { launch, post } = sendCommandIds(written.node.id);
    const rollbackUnlessSent = Effect.gen(function* () {
      if (yield* mayHaveBeenSent(launch, post)) return yield* publishNode("node.added", written);
      yield* TreeChatStore.deleteTreeChatNodes(sql, {
        threadId: input.threadId,
        nodeIds: [written.node.id],
      });
      yield* releaseClaim;
    }).pipe(Effect.ignore);
    return { written, rollbackUnlessSent };
  });

  const postUserNode: TreeChatServiceShape["postUserNode"] = Effect.fn(
    "TreeChatService.postUserNode",
  )(function* (input) {
    yield* assertEnabled;
    if (input.text.trim().length === 0 && input.voice === undefined) {
      return yield* TreeChatStore.treeChatInvalid("Tree Chat card text cannot be empty.");
    }
    const post = Effect.gen(function* () {
      const shell = yield* readThreadShell(input.threadId);
      if (shell === null) {
        if (input.createThread === undefined || threadLaunch === undefined) {
          return yield* TreeChatStore.treeChatNotFound(`Thread ${input.threadId} was not found.`);
        }
        if (input.parentIds.length > 0 || (input.editedFromId ?? null) !== null) {
          return yield* TreeChatStore.treeChatInvalid(
            "Creating a thread from Tree Chat requires a new root card.",
          );
        }
      }
      const existing = yield* TreeChatStore.findTreeChatNodeByClientRequestId(
        sql,
        input.threadId,
        input.clientRequestId,
      );
      // An earlier attempt may have stopped between saving the card and sending it, so a retry
      // sends too. If that fails, the saved card stays for the next retry.
      const { written, rollbackUnlessSent } =
        existing === null
          ? yield* insertUserNode(input)
          : { written: existing, rollbackUnlessSent: Effect.void };
      yield* sendUserNode(written.node, shell, input.createThread).pipe(
        Effect.onError(() => rollbackUnlessSent),
        Effect.mapError((error) =>
          internalError(`Failed to send Tree Chat card: ${error.message}`),
        ),
      );
      return written;
    });
    return nodeResult(yield* writeNode("node.added", input.threadId, post));
  });

  const editUserNode: TreeChatServiceShape["editUserNode"] = Effect.fn(
    "TreeChatService.editUserNode",
  )(function* (input) {
    yield* assertEnabled;
    const edit = Effect.gen(function* () {
      const shell = yield* requireActiveThreadShell(input.threadId);
      const updated = yield* TreeChatStore.updateTreeChatUserNode(sql, input);
      if (!updated.changed) return updated;
      const { node } = updated;
      const commandId = CommandId.make(
        `fork:tree-chat:edit:${input.threadId}:${input.clientRequestId}`,
      );
      let keptSaved = false;
      const rollbackUnlessSent = Effect.gen(function* () {
        if (!(yield* mayHaveBeenSent(commandId))) {
          const rolledBack = yield* TreeChatStore.restoreTreeChatUserNodeText(
            sql,
            input.threadId,
            node.id,
            updated.previousText,
          ).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
          if (rolledBack) return;
        }
        keptSaved = true;
        yield* publishNode("node.updated", updated);
      }).pipe(Effect.ignore);
      yield* loadNodes(input.threadId, node.parents).pipe(
        Effect.flatMap((parentNodes) =>
          triggerAgent(shell, {
            commandId,
            messageId: silentTriggerMessageId(
              MessageId.make(`tree-chat-edit:${node.id}:${input.clientRequestId}`),
            ),
            text: formatTreeChatUserEditPrompt({
              node,
              parentNodes,
              previousText: updated.previousText,
            }),
          }),
        ),
        Effect.onError(() => rollbackUnlessSent),
        Effect.mapError((error) =>
          internalError(
            keptSaved
              ? `Saved card ${node.id}, but failed to trigger agent: ${error.message}`
              : `Failed to edit Tree Chat card: ${error.message}`,
          ),
        ),
      );
      return updated;
    });
    return nodeResult(yield* writeNode("node.updated", input.threadId, edit));
  });

  const applyReaction = Effect.fn("TreeChatService.applyReaction")(function* (
    input: Parameters<TreeChatServiceShape["setReaction"]>[0],
  ) {
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    return yield* writeNode(
      "node.updated",
      input.threadId,
      TreeChatStore.setTreeChatReaction(sql, { ...input, createdAt }),
    );
  });

  const setReaction: TreeChatServiceShape["setReaction"] = Effect.fn("TreeChatService.setReaction")(
    function* (input) {
      yield* assertEnabled;
      return nodeResult(yield* applyReaction(input));
    },
  );

  const setUserReaction: TreeChatServiceShape["setUserReaction"] = Effect.fn(
    "TreeChatService.setUserReaction",
  )(function* (input) {
    yield* assertEnabled;
    const shell = yield* requireActiveThreadShell(input.threadId);
    const updated = yield* applyReaction({ ...input, actor: "user" });
    if (!updated.changed || processRunner === undefined) return nodeResult(updated);
    const fyiForwardCommand = (yield* FyiForwardCommand) ?? bootFyiForwardCommand;
    if (fyiForwardCommand !== undefined && canForwardFyiToThread(shell)) {
      const driverKind =
        providerRegistry === undefined || shell.providerInstanceId === undefined
          ? undefined
          : yield* providerRegistry.getProviders.pipe(
              Effect.map(
                (providers) =>
                  providers.find((provider) => provider.instanceId === shell.providerInstanceId)
                    ?.driver,
              ),
              Effect.orElseSucceed(() => undefined),
            );
      yield* forwardFyi({
        baseDir: serverConfig.baseDir,
        processRunner,
        threadId: input.threadId,
        link: "",
        ...(driverKind === undefined ? {} : { driverKind }),
        messageId: silentTriggerMessageId(
          MessageId.make(`tree-chat-react:${input.nodeId}:${yield* random.uuidV4()}`),
        ),
        message: formatTreeChatUserReactionFyi({
          node: updated.node,
          emoji: input.emoji,
          active: input.active,
        }),
        hasFallbackReceipt: () => Effect.succeed(false),
      }).pipe(Effect.provideService(FyiForwardCommand, fyiForwardCommand));
    }
    return nodeResult(updated);
  });

  const dispatchAction: TreeChatServiceShape["dispatchAction"] = Effect.fn(
    "TreeChatService.dispatchAction",
  )(function* (input) {
    yield* assertEnabled;
    const shell = yield* requireActiveThreadShell(input.threadId);
    const visible = projectVisibleTreeChatNodes((yield* getTree(input.threadId)).nodes);
    let targetNode: TreeChatNode | undefined;
    let subtreeIds: ReadonlyArray<TreeNodeId> | undefined;
    if (input.action.startsWith("card.")) {
      if (!input.nodeId) {
        return yield* TreeChatStore.treeChatInvalid(`Action ${input.action} requires a nodeId.`);
      }
      targetNode = visible.nodes.find((n) => n.id === input.nodeId);
      if (!targetNode) {
        return yield* TreeChatStore.treeChatNotFound(
          `Visible Tree Chat card ${input.nodeId} was not found.`,
        );
      }
      if (input.action === "card.consolidate_subtree") {
        subtreeIds = collectExclusiveSubtreeIds(visible.nodes, input.nodeId);
        if (subtreeIds.length < 2) {
          return yield* TreeChatStore.treeChatInvalid(
            `Card ${input.nodeId} has no visible exclusive descendants.`,
          );
        }
      }
    } else if (visible.nodes.length === 0) {
      return yield* TreeChatStore.treeChatInvalid("Tree Chat canvas has no cards.");
    }
    // Silent trigger on current thread: never spawns a new agent or adds a user card to the tree.
    yield* triggerAgent(shell, {
      commandId: CommandId.make(
        `fork:tree-chat:action:${input.action}:${input.threadId}:${input.clientRequestId}`,
      ),
      messageId: silentTriggerMessageId(
        MessageId.make(`tree-chat-action:${input.action}:${input.clientRequestId}`),
      ),
      text: formatTreeChatActionPrompt({
        action: input.action,
        targetNode,
        subtreeIds,
        visibleCardCount: visible.nodes.length,
      }),
    }).pipe(
      Effect.mapError((error) =>
        internalError(`Failed to trigger assistant for ${input.action}: ${error.message}`),
      ),
    );
    return { ok: true as const, action: input.action, nodeId: input.nodeId ?? null };
  });

  return { postUserNode, editUserNode, setReaction, setUserReaction, dispatchAction };
});
