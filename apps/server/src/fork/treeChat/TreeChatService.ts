import {
  collectExclusiveSubtreeIds,
  projectVisibleTreeChatNodes,
} from "@t3tools/contracts/fork/treeChatTopology";
import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { silentTriggerMessageId } from "@t3tools/contracts/fork/threadSendOptions";
import {
  TREE_CHAT_WS_METHODS,
  type TreeChatCompactionBoundary,
  type TreeChatDeleteUserNodeInput,
  type TreeChatDeleteUserNodeResult,
  type TreeChatDispatchActionInput,
  type TreeChatDispatchActionResult,
  type TreeChatEditUserNodeInput,
  TreeChatError,
  type TreeChatExpandConsolidatedInput,
  type TreeChatExpandConsolidatedResult,
  type TreeChatNode,
  type TreeChatPostUserNodeInput,
  type TreeChatPostUserNodeResult,
  type TreeChatReportViewportInput,
  type TreeChatReportViewportResult,
  type TreeChatSetDoneOverrideInput,
  type TreeChatSetReactionInput,
  type TreeChatSnapshot,
  type TreeChatStreamEvent,
  type TreeChatViewportState,
  type TreeChatVoiceAttachment,
  TreeNodeId,
} from "@t3tools/contracts/fork/treeChat";
import type { ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import {
  parseTreeChatVoiceNodeId,
  treeChatVoiceMessageId,
  treeVoiceToFileAttachment,
} from "@t3tools/shared/fork/voiceTranscription";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as AttachmentClaims from "../../orchestration-v2/AttachmentClaims.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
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
import { isTreeChatPanelEnvEnabled } from "./treeChatCapability.ts";
import {
  buildTreeChatOutline,
  renderTreeChatExportMarkdown,
  type TreeChatOutlineResult,
} from "./treeChatExport.ts";
import {
  formatTreeChatActionPrompt,
  formatTreeChatUserEditPrompt,
  formatTreeChatUserReactionFyi,
  formatTreeChatUserTriggerPrompt,
} from "./treeChatPrompts.ts";
import * as TreeChatStore from "./TreeChatStore.ts";

const MAX_TRACKED_VIEWPORT_THREADS = 256;
const MAX_REPORTED_VISIBLE_NODES = 512;

const sanitizeExportFilePrefix = (raw: string): string =>
  raw
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 96) || "design-tree";

export interface PostAssistantTreeNodeInput {
  readonly threadId: ThreadId;
  readonly parentIds: ReadonlyArray<TreeNodeId>;
  readonly text: string;
  readonly quote?: string | null | undefined;
  readonly sourceRunId?: RunId | null | undefined;
  readonly clientRequestId?: string | null | undefined;
}

export type SetTreeChatReactionInput = TreeChatSetReactionInput & {
  readonly actor: TreeChatNode["role"];
};

export interface TreeChatServiceShape {
  readonly getTree: (
    threadId: ThreadId,
    options?: { readonly afterSeq?: number | undefined },
  ) => Effect.Effect<TreeChatSnapshot, TreeChatError>;
  readonly postUserNode: (
    input: TreeChatPostUserNodeInput,
  ) => Effect.Effect<TreeChatPostUserNodeResult, TreeChatError>;
  readonly editUserNode: (
    input: TreeChatEditUserNodeInput,
  ) => Effect.Effect<TreeChatPostUserNodeResult, TreeChatError>;
  readonly deleteUserNode: (
    input: TreeChatDeleteUserNodeInput,
  ) => Effect.Effect<TreeChatDeleteUserNodeResult, TreeChatError>;
  readonly postAssistantNode: (
    input: PostAssistantTreeNodeInput,
  ) => Effect.Effect<TreeChatPostUserNodeResult, TreeChatError>;
  readonly editNode: (
    input: TreeChatStore.UpdateTreeChatNodeInput,
  ) => Effect.Effect<TreeChatPostUserNodeResult, TreeChatError>;
  readonly deleteNodes: (
    input: TreeChatStore.DeleteTreeChatNodesInput,
  ) => Effect.Effect<TreeChatStore.DeleteTreeChatNodesResult, TreeChatError>;
  readonly setUserReaction: (
    input: TreeChatSetReactionInput,
  ) => Effect.Effect<TreeChatPostUserNodeResult, TreeChatError>;
  readonly setReaction: (
    input: SetTreeChatReactionInput,
  ) => Effect.Effect<TreeChatPostUserNodeResult, TreeChatError>;
  readonly setDoneOverride: (
    input: TreeChatSetDoneOverrideInput,
  ) => Effect.Effect<TreeChatPostUserNodeResult, TreeChatError>;
  readonly consolidateSubtree: (input: {
    readonly threadId: ThreadId;
    readonly rootNodeId: TreeNodeId;
    readonly text: string;
    readonly sourceRunId?: RunId | null | undefined;
    readonly clientRequestId?: string | null | undefined;
  }) => Effect.Effect<
    {
      readonly node: TreeChatNode;
      readonly hiddenIds: ReadonlyArray<TreeNodeId>;
      readonly latestSeq: number;
    },
    TreeChatError
  >;
  readonly expandConsolidated: (
    input: TreeChatExpandConsolidatedInput,
  ) => Effect.Effect<TreeChatExpandConsolidatedResult, TreeChatError>;
  readonly dispatchAction: (
    input: TreeChatDispatchActionInput,
  ) => Effect.Effect<TreeChatDispatchActionResult, TreeChatError>;
  readonly reportViewport: (
    input: TreeChatReportViewportInput,
  ) => Effect.Effect<TreeChatReportViewportResult, TreeChatError>;
  readonly getOutline: (input: {
    readonly threadId: ThreadId;
    readonly branchRootId?: TreeNodeId | undefined;
    readonly viewportOnly?: boolean | undefined;
  }) => Effect.Effect<TreeChatOutlineResult, TreeChatError>;
  readonly exportMarkdown: (input: {
    readonly threadId: ThreadId;
    readonly outputDir?: string | undefined;
    readonly filePrefix?: string | undefined;
  }) => Effect.Effect<
    {
      readonly visiblePath: string;
      readonly appendixPath: string;
      readonly visibleCardCount: number;
      readonly rawCardCount: number;
      readonly consolidatedCount: number;
      readonly visibleBytes: number;
      readonly appendixBytes: number;
      readonly visibleMarkdown: string;
      readonly appendixMarkdown: string;
    },
    TreeChatError
  >;
  readonly subscribe: (threadId: ThreadId) => Stream.Stream<TreeChatStreamEvent, TreeChatError>;
}

export class TreeChatService extends Context.Service<TreeChatService, TreeChatServiceShape>()(
  "t3/fork/treeChat/TreeChatService",
) {}

const disabledError = new TreeChatError({
  code: "disabled",
  message: "Tree Chat panel is disabled on this server.",
});

const internalError = (message: string) => new TreeChatError({ code: "internal", message });

const nodeResult = ({ node, latestSeq }: TreeChatStore.TreeChatNodeWrite) => ({ node, latestSeq });

export interface MakeTreeChatServiceOptions {
  readonly isEnabled?: () => boolean;
}

const makeTreeChatService = Effect.fn("TreeChatService.make")(function* (
  options?: MakeTreeChatServiceOptions,
) {
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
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
  const orchestrator = Option.getOrUndefined(
    yield* Effect.serviceOption(Orchestrator.OrchestratorV2),
  );
  const threadLaunch = Option.getOrUndefined(
    yield* Effect.serviceOption(ThreadLaunchService.ThreadLaunchService),
  );
  const bootFyiForwardCommand = yield* FyiForwardCommand;
  const isEnabled = options?.isEnabled ?? isTreeChatPanelEnvEnabled;

  yield* TreeChatStore.ensureTreeChatSchema(sql);

  const threadLocks = yield* KeyedLock.make<ThreadId>();
  const events = yield* PubSub.sliding<TreeChatStreamEvent>(128);
  const viewportByThreadId = new Map<ThreadId, TreeChatViewportState>();

  const publishSnapshot = (snapshot: TreeChatSnapshot) =>
    PubSub.publish(events, { type: "snapshot", snapshot });

  const publishNode = (
    type: "node.added" | "node.updated",
    { node, latestSeq }: TreeChatStore.TreeChatNodeWrite,
  ) => PubSub.publish(events, { type, threadId: node.threadId, node, latestSeq });

  /** Runs one card write under the thread lock and tells subscribers when it changed the card. */
  const writeNode = <Written extends TreeChatStore.TreeChatNodeWrite, E, R>(
    type: "node.added" | "node.updated",
    threadId: ThreadId,
    write: Effect.Effect<Written, E, R>,
  ) =>
    threadLocks.withLock(
      threadId,
      write.pipe(
        Effect.tap((written) => (written.changed ? publishNode(type, written) : Effect.void)),
        Effect.uninterruptible,
      ),
    );

  const deleteAndPublish = <E, R>(
    threadId: ThreadId,
    write: Effect.Effect<TreeChatStore.DeleteTreeChatNodesResult, E, R>,
  ) =>
    threadLocks.withLock(
      threadId,
      write.pipe(
        Effect.tap((result) =>
          PubSub.publish(events, { type: "nodes.deleted", threadId, ...result }),
        ),
        Effect.uninterruptible,
      ),
    );

  const assertEnabled = Effect.suspend(() =>
    isEnabled() ? Effect.void : Effect.fail(disabledError),
  );

  const newNodeId = random.uuidV4().pipe(Effect.map((uuid) => TreeNodeId.make(`tc-${uuid}`)));

  /** `null` when the thread was never created. A deleted thread is an error. */
  const readVisibleThreadShell = Effect.fn("TreeChatService.readVisibleThreadShell")(function* (
    threadId: ThreadId,
  ) {
    const shell = yield* threadManagement
      .getThreadShell(threadId)
      .pipe(
        Effect.mapError((error) =>
          internalError(`Failed to inspect thread ${threadId}: ${String(error)}`),
        ),
      );
    if (shell !== null && shell.deletedAt !== null) {
      return yield* TreeChatStore.treeChatNotFound(`Thread ${threadId} was not found.`);
    }
    return shell;
  });

  /** `null` when the thread was never created. A deleted or archived thread is an error. */
  const readThreadShell = Effect.fn("TreeChatService.readThreadShell")(function* (
    threadId: ThreadId,
  ) {
    const shell = yield* readVisibleThreadShell(threadId);
    if (shell !== null && shell.archivedAt !== null) {
      return yield* TreeChatStore.treeChatInvalid(`Thread ${threadId} is archived.`);
    }
    return shell;
  });

  const requireActiveThreadShell = Effect.fn("TreeChatService.requireActiveThreadShell")(function* (
    threadId: ThreadId,
  ) {
    return (
      (yield* readThreadShell(threadId)) ??
      (yield* TreeChatStore.treeChatNotFound(`Thread ${threadId} was not found.`))
    );
  });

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

  const readCompactions = Effect.fn("TreeChatService.readCompactions")(function* (
    threadId: ThreadId,
  ): Effect.fn.Return<ReadonlyArray<TreeChatCompactionBoundary>> {
    const records = yield* threadManagement
      .getThreadRecords(threadId, ["turnItems"], { turnItemTypes: ["compaction"] })
      .pipe(Effect.orElseSucceed(() => null));
    if (records === null) return [];
    return records.turnItems
      .filter((item) => item.type === "compaction")
      .map((item) => ({
        id: item.id,
        createdAt: DateTime.formatIso(item.completedAt ?? item.startedAt ?? item.updatedAt),
        summary: item.summary ?? null,
      }));
  });

  const getTree: TreeChatServiceShape["getTree"] = Effect.fn("TreeChatService.getTree")(
    function* (threadId, getOptions) {
      yield* assertEnabled;
      yield* readVisibleThreadShell(threadId);
      const [nodes, latestSeq, compactions] = yield* Effect.all([
        TreeChatStore.listTreeChatNodes(sql, threadId, getOptions),
        TreeChatStore.getTreeChatLatestSeq(sql, threadId),
        readCompactions(threadId),
      ]);
      return { threadId, nodes, compactions, latestSeq };
    },
  );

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
        "Tree Chat voice card requires a valid recorded WAV attachment.",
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
      const maybeSent = yield* Effect.forEach([launch, post], isAccepted).pipe(
        Effect.map((accepted) => accepted.includes(true)),
        Effect.orElseSucceed(() => true),
      );
      if (maybeSent) return yield* publishNode("node.added", written);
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
        const maybeSent = yield* isAccepted(commandId).pipe(Effect.orElseSucceed(() => true));
        if (!maybeSent) {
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

  const postAssistantNode: TreeChatServiceShape["postAssistantNode"] = Effect.fn(
    "TreeChatService.postAssistantNode",
  )(function* (input) {
    yield* assertEnabled;
    const text = input.text.trim();
    if (text.length === 0) {
      return yield* TreeChatStore.treeChatInvalid("Tree Chat reply text cannot be empty.");
    }
    return nodeResult(
      yield* writeNode(
        "node.added",
        input.threadId,
        TreeChatStore.insertTreeChatNode(sql, {
          id: yield* newNodeId,
          threadId: input.threadId,
          parents: input.parentIds,
          role: "assistant",
          text,
          quote: input.quote ?? null,
          sourceRunId: input.sourceRunId ?? null,
          editedFromId: null,
          createdAt: DateTime.formatIso(yield* DateTime.now),
          clientRequestId: input.clientRequestId ?? null,
        }),
      ),
    );
  });

  const editNode: TreeChatServiceShape["editNode"] = Effect.fn("TreeChatService.editNode")(
    function* (input) {
      yield* assertEnabled;
      return nodeResult(
        yield* writeNode(
          "node.updated",
          input.threadId,
          TreeChatStore.updateTreeChatNode(sql, input),
        ),
      );
    },
  );

  const deleteNodes: TreeChatServiceShape["deleteNodes"] = Effect.fn("TreeChatService.deleteNodes")(
    function* (input) {
      yield* assertEnabled;
      return yield* deleteAndPublish(input.threadId, TreeChatStore.deleteTreeChatNodes(sql, input));
    },
  );

  const applyReaction = Effect.fn("TreeChatService.applyReaction")(function* (
    input: SetTreeChatReactionInput,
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
    const fyiForwardCommand = (yield* FyiForwardCommand) ?? bootFyiForwardCommand;
    if (
      updated.changed &&
      processRunner !== undefined &&
      fyiForwardCommand !== undefined &&
      canForwardFyiToThread(shell)
    ) {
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

  const setDoneOverride: TreeChatServiceShape["setDoneOverride"] = Effect.fn(
    "TreeChatService.setDoneOverride",
  )(function* (input) {
    yield* assertEnabled;
    yield* requireActiveThreadShell(input.threadId);
    return nodeResult(
      yield* writeNode(
        "node.updated",
        input.threadId,
        TreeChatStore.setTreeChatDoneOverride(sql, input),
      ),
    );
  });

  const deleteUserNode: TreeChatServiceShape["deleteUserNode"] = Effect.fn(
    "TreeChatService.deleteUserNode",
  )(function* (input) {
    yield* assertEnabled;
    yield* requireActiveThreadShell(input.threadId);
    return yield* deleteAndPublish(
      input.threadId,
      TreeChatStore.deleteTreeChatUserNode(sql, input),
    );
  });

  const consolidateSubtree: TreeChatServiceShape["consolidateSubtree"] = Effect.fn(
    "TreeChatService.consolidateSubtree",
  )(function* (input) {
    yield* assertEnabled;
    return yield* threadLocks.withLock(
      input.threadId,
      Effect.gen(function* () {
        const { node, hiddenIds, latestSeq, changed } =
          yield* TreeChatStore.consolidateTreeChatSubtree(sql, {
            id: yield* newNodeId,
            threadId: input.threadId,
            rootNodeId: input.rootNodeId,
            text: input.text,
            sourceRunId: input.sourceRunId ?? null,
            createdAt: DateTime.formatIso(yield* DateTime.now),
            clientRequestId: input.clientRequestId ?? null,
          });
        if (changed) yield* publishSnapshot(yield* getTree(input.threadId));
        return { node, hiddenIds, latestSeq };
      }),
    );
  });

  const expandConsolidated: TreeChatServiceShape["expandConsolidated"] = Effect.fn(
    "TreeChatService.expandConsolidated",
  )(function* (input) {
    yield* assertEnabled;
    yield* requireActiveThreadShell(input.threadId);
    return yield* threadLocks.withLock(
      input.threadId,
      Effect.gen(function* () {
        const res = yield* TreeChatStore.expandConsolidatedTreeChatNode(sql, input);
        yield* publishSnapshot(yield* getTree(input.threadId));
        return res;
      }),
    );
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

  const reportViewport: TreeChatServiceShape["reportViewport"] = Effect.fn(
    "TreeChatService.reportViewport",
  )(function* (input) {
    yield* assertEnabled;
    viewportByThreadId.delete(input.threadId);
    viewportByThreadId.set(input.threadId, {
      focusedNodeId: input.focusedNodeId,
      visibleNodeIds: [...new Set(input.visibleNodeIds)].slice(0, MAX_REPORTED_VISIBLE_NODES),
      viewMode: input.viewMode,
      updatedAt: DateTime.formatIso(yield* DateTime.now),
    });
    for (const oldest of viewportByThreadId.keys()) {
      if (viewportByThreadId.size <= MAX_TRACKED_VIEWPORT_THREADS) break;
      viewportByThreadId.delete(oldest);
    }
    return { ok: true as const };
  });

  const getOutline: TreeChatServiceShape["getOutline"] = Effect.fn("TreeChatService.getOutline")(
    function* (input) {
      const outline = buildTreeChatOutline({
        snapshot: yield* getTree(input.threadId),
        viewport: viewportByThreadId.get(input.threadId) ?? null,
        branchRootId: input.branchRootId,
        viewportOnly: input.viewportOnly,
      });
      if (input.branchRootId && !input.viewportOnly && outline.nodes.length === 0) {
        return yield* TreeChatStore.treeChatNotFound(
          `Visible Tree Chat card ${input.branchRootId} was not found.`,
        );
      }
      return outline;
    },
  );

  const exportMarkdown: TreeChatServiceShape["exportMarkdown"] = Effect.fn(
    "TreeChatService.exportMarkdown",
  )(function* (input) {
    const [snapshot, shell, now] = yield* Effect.all([
      getTree(input.threadId),
      threadManagement.getThreadShell(input.threadId).pipe(Effect.orElseSucceed(() => null)),
      DateTime.now,
    ]);
    const trimmedDir = input.outputDir?.trim() ?? "";
    if (trimmedDir && !path.isAbsolute(trimmedDir)) {
      return yield* TreeChatStore.treeChatInvalid("outputDir must be an absolute directory path.");
    }
    const targetDir = trimmedDir
      ? path.resolve(trimmedDir)
      : path.join(serverConfig.baseDir, "exports", "tree-chat");
    const prefix = sanitizeExportFilePrefix(input.filePrefix ?? `design-tree-${input.threadId}`);
    const visibleFileName = `${prefix}.md`;
    const appendixFileName = `${prefix}.appendix.md`;
    const visiblePath = path.join(targetDir, visibleFileName);
    const appendixPath = path.join(targetDir, appendixFileName);
    const rendered = renderTreeChatExportMarkdown({
      threadId: input.threadId,
      threadTitle: shell?.title,
      exportedAt: DateTime.formatIso(now),
      snapshot,
      visibleFileName,
      appendixFileName,
    });
    yield* fileSystem.makeDirectory(targetDir, { recursive: true }).pipe(
      Effect.andThen(
        Effect.all([
          fileSystem.writeFileString(visiblePath, rendered.visibleMarkdown),
          fileSystem.writeFileString(appendixPath, rendered.appendixMarkdown),
        ]),
      ),
      Effect.mapError((e) => internalError(`Failed to write export files: ${String(e)}`)),
    );
    return {
      ...rendered,
      visiblePath,
      appendixPath,
      visibleBytes: Buffer.byteLength(rendered.visibleMarkdown, "utf8"),
      appendixBytes: Buffer.byteLength(rendered.appendixMarkdown, "utf8"),
    };
  });

  const subscribe: TreeChatServiceShape["subscribe"] = (threadId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* assertEnabled;
        const { subscription, initial } = yield* threadLocks.withLock(
          threadId,
          Effect.gen(function* () {
            const sub = yield* PubSub.subscribe(events);
            const snap = yield* getTree(threadId);
            return { subscription: sub, initial: snap };
          }),
        );
        const initialEvent: TreeChatStreamEvent = {
          type: "snapshot",
          snapshot: initial,
        };
        const liveEvents = Stream.fromSubscription(subscription).pipe(
          Stream.filter((event) =>
            event.type === "snapshot"
              ? event.snapshot.threadId === threadId
              : event.threadId === threadId,
          ),
        );
        return Stream.concat(Stream.succeed(initialEvent), liveEvents);
      }),
    );

  if (orchestrator !== undefined) {
    const voiceTranscriptUpdates = yield* KeyedLock.makeRunner<ThreadId>();
    const syncVoiceTranscriptUpdate = Effect.fn("TreeChatService.syncVoiceTranscriptUpdate")(
      function* (threadId: ThreadId, nodeId: TreeNodeId) {
        yield* threadLocks.withLock(
          threadId,
          TreeChatStore.touchTreeChatNodeSeq(sql, threadId, nodeId).pipe(
            Effect.flatMap((touched) =>
              touched === null ? Effect.void : publishNode("node.updated", touched),
            ),
            Effect.ignore,
          ),
        );
      },
    );

    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) => {
        if (event.type !== "message.updated" || event.payload.voiceTranscripts === undefined) {
          return Effect.void;
        }
        const nodeId = parseTreeChatVoiceNodeId(event.payload.id);
        if (nodeId === null) return Effect.void;
        return voiceTranscriptUpdates.run(
          event.threadId,
          syncVoiceTranscriptUpdate(event.threadId, nodeId),
        );
      }),
    );
  }

  return TreeChatService.of({
    getTree,
    postUserNode,
    editUserNode,
    deleteUserNode,
    postAssistantNode,
    editNode,
    deleteNodes,
    setUserReaction,
    setReaction,
    setDoneOverride,
    consolidateSubtree,
    expandConsolidated,
    dispatchAction,
    reportViewport,
    getOutline,
    exportMarkdown,
    subscribe,
  });
});

export const layer = Layer.effect(TreeChatService, makeTreeChatService());

export const layerWithOptions = (options: MakeTreeChatServiceOptions) =>
  Layer.effect(TreeChatService, makeTreeChatService(options));

const failDisabled = () => Effect.fail(disabledError);

const unavailableService = TreeChatService.of({
  getTree: failDisabled,
  postUserNode: failDisabled,
  editUserNode: failDisabled,
  deleteUserNode: failDisabled,
  postAssistantNode: failDisabled,
  editNode: failDisabled,
  deleteNodes: failDisabled,
  setUserReaction: failDisabled,
  setReaction: failDisabled,
  setDoneOverride: failDisabled,
  consolidateSubtree: failDisabled,
  expandConsolidated: failDisabled,
  dispatchAction: failDisabled,
  reportViewport: failDisabled,
  getOutline: failDisabled,
  exportMarkdown: failDisabled,
  subscribe: () => Stream.fail(disabledError),
});

export const orUnavailable: Effect.Effect<TreeChatServiceShape> = Effect.serviceOption(
  TreeChatService,
).pipe(Effect.map(Option.getOrElse(() => unavailableService)));

export const makeTreeChatWsRpcHandlers = (treeChat: TreeChatServiceShape) => ({
  [TREE_CHAT_WS_METHODS.getTree]: (input: { readonly threadId: ThreadId }) =>
    treeChat.getTree(input.threadId),
  [TREE_CHAT_WS_METHODS.postUserNode]: treeChat.postUserNode,
  [TREE_CHAT_WS_METHODS.editUserNode]: treeChat.editUserNode,
  [TREE_CHAT_WS_METHODS.deleteUserNode]: treeChat.deleteUserNode,
  [TREE_CHAT_WS_METHODS.setReaction]: treeChat.setUserReaction,
  [TREE_CHAT_WS_METHODS.setDoneOverride]: treeChat.setDoneOverride,
  [TREE_CHAT_WS_METHODS.expandConsolidated]: treeChat.expandConsolidated,
  [TREE_CHAT_WS_METHODS.dispatchAction]: treeChat.dispatchAction,
  [TREE_CHAT_WS_METHODS.reportViewport]: treeChat.reportViewport,
  [TREE_CHAT_WS_METHODS.subscribe]: (input: { readonly threadId: ThreadId }) =>
    treeChat.subscribe(input.threadId),
});
