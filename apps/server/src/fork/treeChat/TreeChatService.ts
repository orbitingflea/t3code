import {
  collectExclusiveSubtreeIds,
  projectVisibleTreeChatNodes,
} from "@t3tools/contracts/fork/treeChatTopology";
import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { silentTriggerMessageId } from "@t3tools/contracts/fork/threadSendOptions";
import {
  TREE_CHAT_CONSOLIDATE_TOOL_NAME,
  TREE_CHAT_DELETE_TOOL_NAME,
  TREE_CHAT_EDIT_TOOL_NAME,
  TREE_CHAT_OUTLINE_TOOL_NAME,
  TREE_CHAT_REACT_TOOL_NAME,
  TREE_CHAT_READ_TOOL_NAME,
  TREE_CHAT_REPLY_TOOL_NAME,
  TREE_CHAT_WS_METHODS,
  type TreeChatActionKind,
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
  type TreeChatReactionEmoji,
  type TreeChatReportViewportInput,
  type TreeChatReportViewportResult,
  type TreeChatSetDoneOverrideInput,
  type TreeChatSetReactionInput,
  type TreeChatSnapshot,
  type TreeChatStreamEvent,
  type TreeChatViewportState,
  type TreeChatVoiceAttachment,
  TreeNodeId,
  type TreeNodeRole,
} from "@t3tools/contracts/fork/treeChat";
import type { ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import {
  formatTreeChatNodeText,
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
  consolidateTreeChatSubtree,
  deleteTreeChatNodes,
  deleteTreeChatUserNode,
  ensureTreeChatSchema,
  expandConsolidatedTreeChatNode,
  findTreeChatNodeByClientRequestId,
  getTreeChatLatestSeq,
  getTreeChatNodesByIds,
  insertTreeChatNode,
  listTreeChatNodes,
  setTreeChatDoneOverride,
  setTreeChatReaction,
  touchTreeChatNodeSeq,
  updateTreeChatNode,
  updateTreeChatUserNode,
} from "./TreeChatStore.ts";

const PARENT_EXCERPT_MAX_CHARS = 240;
const MAX_TRACKED_VIEWPORT_THREADS = 256;
const MAX_REPORTED_VISIBLE_NODES = 512;

function excerptText(text: string): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= PARENT_EXCERPT_MAX_CHARS) return singleLine;
  return `${singleLine.slice(0, PARENT_EXCERPT_MAX_CHARS - 1)}…`;
}

function formatTreeChatUserTriggerPrompt(input: {
  readonly node: TreeChatNode;
  readonly parentNodes: ReadonlyArray<TreeChatNode>;
  readonly editedFromNode?: TreeChatNode | undefined;
}): string {
  const lines: Array<string> = [
    `[Tree Chat] User added card \`${input.node.id}\` on the right-panel Tree Chat canvas.`,
  ];
  if (input.parentNodes.length === 0) {
    lines.push("Parent: (new root card)");
  } else {
    for (const parent of input.parentNodes) {
      lines.push(
        `Parent \`${parent.id}\` (${parent.role}): "${excerptText(formatTreeChatNodeText(parent))}"`,
      );
    }
  }
  if (input.editedFromNode !== undefined) {
    lines.push(
      `Edited sibling of \`${input.editedFromNode.id}\` (history preserved; answer this new sibling).`,
    );
  }
  if (input.node.quote !== null && input.node.quote.trim().length > 0) {
    lines.push(`Quoted excerpt: "${input.node.quote.trim()}"`);
  }
  lines.push("");
  if (input.node.voice !== undefined) {
    if (input.node.text.trim().length > 0) {
      lines.push(input.node.text);
      lines.push("");
      lines.push("[Voice recording attached, listen to the attached audio file.]");
    } else {
      lines.push("[Voice message attached, listen to the attached audio file.]");
    }
  } else {
    lines.push(input.node.text);
  }
  lines.push("");
  lines.push(
    `On the Tree Chat canvas: call \`${TREE_CHAT_REACT_TOOL_NAME}\` on \`${input.node.id}\` (without posting a new card) for a simple acknowledgment or agreement. Otherwise reply with \`${TREE_CHAT_REPLY_TOOL_NAME}\` (\`parentId: "${input.node.id}"\` or \`parentIds\`). You can also edit any card's text, quote, or parent links with \`${TREE_CHAT_EDIT_TOOL_NAME}\` (for example \`addParentIds: ["${input.node.id}"]\` to consolidate overlapping branches, \`parentIds\` to replace links, or \`removeParentIds\`), or remove obsolete/duplicate cards with \`${TREE_CHAT_DELETE_TOOL_NAME}\` (default splices children to surviving parents; set \`cascade: true\` to remove an exclusive subtree). Keep normal linear chat replies in left chat only when needed.`,
  );
  return lines.join("\n");
}

function formatTreeChatUserEditPrompt(input: {
  readonly node: TreeChatNode;
  readonly parentNodes: ReadonlyArray<TreeChatNode>;
  readonly previousText: string;
}): string {
  const lines: Array<string> = [
    `[Tree Chat] User edited card \`${input.node.id}\` in place on the right-panel Tree Chat canvas.`,
  ];
  if (input.parentNodes.length === 0) {
    lines.push("Parent: (root card)");
  } else {
    for (const parent of input.parentNodes) {
      lines.push(
        `Parent \`${parent.id}\` (${parent.role}): "${excerptText(formatTreeChatNodeText(parent))}"`,
      );
    }
  }
  lines.push(`Previous text: "${excerptText(input.previousText)}"`);
  if (input.node.quote !== null && input.node.quote.trim().length > 0) {
    lines.push(`Quoted excerpt: "${input.node.quote.trim()}"`);
  }
  lines.push("");
  lines.push(input.node.text);
  lines.push("");
  lines.push(
    `Respond to the updated text on the Tree Chat canvas: call \`${TREE_CHAT_REACT_TOOL_NAME}\` on \`${input.node.id}\` if a simple acknowledgment suffices, edit any card's text, quote, or parent links in place with \`${TREE_CHAT_EDIT_TOOL_NAME}\`, remove obsolete cards with \`${TREE_CHAT_DELETE_TOOL_NAME}\`, or reply with \`${TREE_CHAT_REPLY_TOOL_NAME}\` (\`parentId: "${input.node.id}"\`). Consolidate overlapping topics rather than repeating answers across branches.`,
  );
  return lines.join("\n");
}

function formatTreeChatUserReactionFyi(input: {
  readonly node: TreeChatNode;
  readonly emoji: TreeChatReactionEmoji;
  readonly active: boolean;
}): string {
  const verb = input.active ? `reacted ${input.emoji} on` : `removed ${input.emoji} from`;
  return `[Tree Chat] User ${verb} card \`${input.node.id}\` (${input.node.role}): "${excerptText(formatTreeChatNodeText(input.node))}"`;
}

function formatTreeChatActionPrompt(input: {
  readonly action: TreeChatActionKind;
  readonly targetNode?: TreeChatNode | undefined;
  readonly subtreeIds?: ReadonlyArray<TreeNodeId> | undefined;
  readonly visibleCardCount: number;
}): string {
  const n = input.targetNode;
  const targetExcerpt = n ? excerptText(formatTreeChatNodeText(n)) : "";
  switch (input.action) {
    case "card.tldr":
      return `[Tree Chat Action: TLDR] Rewrite card \`${n!.id}\` (${n!.role}) concisely in place.\nExcerpt: "${targetExcerpt}"\n\nUse \`${TREE_CHAT_READ_TOOL_NAME}\` if needed, then \`${TREE_CHAT_EDIT_TOOL_NAME}\` on \`${n!.id}\`. Do not post a new card or change its done state.`;
    case "card.refresh":
      return `[Tree Chat Action: Refresh] Update stale details in card \`${n!.id}\` (${n!.role}) in place to match latest Tree Chat decisions.\nExcerpt: "${targetExcerpt}"\n\nCheck \`${TREE_CHAT_OUTLINE_TOOL_NAME}\` / \`${TREE_CHAT_READ_TOOL_NAME}\`, then \`${TREE_CHAT_EDIT_TOOL_NAME}\` on \`${n!.id}\`. Do not post a new card or change its done state.`;
    case "card.consolidate_subtree": {
      const ids = input.subtreeIds ?? [n!.id];
      return `[Tree Chat Action: Consolidate Subtree] Consolidate subtree rooted at \`${n!.id}\` (${ids.length} visible cards: ${ids.map((id) => `\`${id}\``).join(", ")}) into one summary card.\nRoot excerpt: "${targetExcerpt}"\n\nRead via \`${TREE_CHAT_READ_TOOL_NAME}\` / \`${TREE_CHAT_OUTLINE_TOOL_NAME}\` and call \`${TREE_CHAT_CONSOLIDATE_TOOL_NAME}\` (\`rootNodeId: "${n!.id}"\`). Original cards stay stored losslessly underneath.`;
    }
    case "tree.check_gaps":
      return `[Tree Chat Action: Check Gaps & Conflicts] Inspect this Tree Chat (${input.visibleCardCount} visible cards) for gaps, open questions, or branch conflicts.\n\nCall \`${TREE_CHAT_OUTLINE_TOOL_NAME}\` first, read branches with \`${TREE_CHAT_READ_TOOL_NAME}\`, and report concrete findings via \`${TREE_CHAT_REPLY_TOOL_NAME}\` (or left chat).`;
    case "tree.organize":
      return `[Tree Chat Action: Organize Tree] Review and tidy this Tree Chat (${input.visibleCardCount} visible cards): refresh stale cards, remove duplicates, and consolidate settled subtrees.\n\nCall \`${TREE_CHAT_OUTLINE_TOOL_NAME}\` first, inspect via \`${TREE_CHAT_READ_TOOL_NAME}\`, and apply updates with \`${TREE_CHAT_EDIT_TOOL_NAME}\`, \`${TREE_CHAT_CONSOLIDATE_TOOL_NAME}\`, or \`${TREE_CHAT_DELETE_TOOL_NAME}\`.`;
  }
}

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

export interface EditTreeNodeInput {
  readonly threadId: ThreadId;
  readonly nodeId: TreeNodeId;
  readonly text?: string | undefined;
  readonly quote?: string | null | undefined;
  readonly parentIds?: ReadonlyArray<TreeNodeId> | undefined;
  readonly addParentIds?: ReadonlyArray<TreeNodeId> | undefined;
  readonly removeParentIds?: ReadonlyArray<TreeNodeId> | undefined;
}

export interface DeleteTreeNodesInput {
  readonly threadId: ThreadId;
  readonly nodeIds: ReadonlyArray<TreeNodeId>;
  readonly cascade?: boolean | undefined;
}

export interface DeleteTreeNodesResult {
  readonly deletedIds: ReadonlyArray<TreeNodeId>;
  readonly updatedNodes: ReadonlyArray<TreeChatNode>;
  readonly latestSeq: number;
}

export interface SetTreeChatReactionInput {
  readonly threadId: ThreadId;
  readonly nodeId: TreeNodeId;
  readonly actor: TreeNodeRole;
  readonly emoji: TreeChatReactionEmoji;
  readonly active: boolean;
}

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
    input: EditTreeNodeInput,
  ) => Effect.Effect<TreeChatPostUserNodeResult, TreeChatError>;
  readonly deleteNodes: (
    input: DeleteTreeNodesInput,
  ) => Effect.Effect<DeleteTreeNodesResult, TreeChatError>;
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

  yield* ensureTreeChatSchema(sql);

  const threadLocks = yield* KeyedLock.make<ThreadId>();
  const events = yield* PubSub.sliding<TreeChatStreamEvent>(128);
  const viewportByThreadId = new Map<ThreadId, TreeChatViewportState>();

  const publishSnapshot = (snapshot: TreeChatSnapshot) =>
    PubSub.publish(events, {
      type: "snapshot" as const,
      snapshot,
    });

  const publishNodeAdded = (threadId: ThreadId, node: TreeChatNode, latestSeq: number) =>
    PubSub.publish(events, {
      type: "node.added" as const,
      threadId,
      node,
      latestSeq,
    });

  const publishNodeUpdated = (threadId: ThreadId, node: TreeChatNode, latestSeq: number) =>
    PubSub.publish(events, {
      type: "node.updated" as const,
      threadId,
      node,
      latestSeq,
    });

  const publishNodesDeleted = (
    threadId: ThreadId,
    deletedIds: ReadonlyArray<TreeNodeId>,
    updatedNodes: ReadonlyArray<TreeChatNode>,
    latestSeq: number,
  ) =>
    PubSub.publish(events, {
      type: "nodes.deleted" as const,
      threadId,
      deletedIds,
      updatedNodes,
      latestSeq,
    });

  const assertEnabled = Effect.suspend(() =>
    isEnabled() ? Effect.void : Effect.fail(disabledError),
  );

  const requireActiveThreadShell = Effect.fn("TreeChatService.requireActiveThreadShell")(function* (
    threadId: ThreadId,
  ) {
    const shell = yield* threadManagement.getThreadShell(threadId).pipe(
      Effect.mapError(
        (error) =>
          new TreeChatError({
            code: "internal",
            message: `Failed to inspect thread ${threadId}: ${String(error)}`,
          }),
      ),
    );
    if (shell === null || shell.deletedAt !== null) {
      return yield* new TreeChatError({
        code: "not_found",
        message: `Thread ${threadId} was not found.`,
      });
    }
    if (shell.archivedAt !== null) {
      return yield* new TreeChatError({
        code: "invalid_request",
        message: `Thread ${threadId} is archived.`,
      });
    }
    return shell;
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
      const [nodes, latestSeq, compactions] = yield* Effect.all([
        listTreeChatNodes(sql, threadId, getOptions).pipe(
          Effect.mapError(
            (error) =>
              new TreeChatError({
                code: "internal",
                message: `Failed to load Tree Chat nodes: ${String(error)}`,
              }),
          ),
        ),
        getTreeChatLatestSeq(sql, threadId).pipe(
          Effect.mapError(
            (error) =>
              new TreeChatError({
                code: "internal",
                message: `Failed to load Tree Chat sequence: ${String(error)}`,
              }),
          ),
        ),
        readCompactions(threadId),
      ]);
      return {
        threadId,
        nodes,
        compactions,
        latestSeq,
      };
    },
  );

  const loadParentNodes = Effect.fn("TreeChatService.loadParentNodes")(function* (
    threadId: ThreadId,
    parentIds: ReadonlyArray<TreeNodeId>,
    extraIds: ReadonlyArray<TreeNodeId> = [],
  ) {
    const lookupIds = [...parentIds, ...extraIds];
    const referenced = yield* getTreeChatNodesByIds(sql, threadId, lookupIds).pipe(
      Effect.orElseSucceed(() => [] as ReadonlyArray<TreeChatNode>),
    );
    const byId = new Map(referenced.map((item) => [item.id, item] as const));
    const parentNodes = parentIds.flatMap((parentId) => {
      const found = byId.get(parentId);
      return found === undefined ? [] : [found];
    });
    return { parentNodes, byId };
  });

  const claimTreeVoiceAttachment = Effect.fn("TreeChatService.claimTreeVoiceAttachment")(function* (
    threadId: ThreadId,
    inputVoice: TreeChatVoiceAttachment,
  ) {
    const requestedAttachment = treeVoiceToFileAttachment(inputVoice);
    if (voiceMessageDuration(requestedAttachment) === null) {
      return yield* new TreeChatError({
        code: "invalid_request",
        message: "Tree Chat voice card requires a valid recorded WAV attachment.",
      });
    }
    if (!AttachmentClaims.attachmentIsPendingUpload(requestedAttachment)) {
      return yield* new TreeChatError({
        code: "invalid_request",
        message: "Tree Chat voice attachment must be a pending upload.",
      });
    }
    const claimed = yield* AttachmentClaims.claimPendingAttachments({
      threadId,
      attachments: [requestedAttachment],
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(ServerConfig.ServerConfig, serverConfig),
      Effect.provideService(DocumentText.DocumentText, documentText),
      Effect.mapError(
        (error) =>
          new TreeChatError({
            code: "invalid_request",
            message: error.message,
          }),
      ),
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

  const postUserNode: TreeChatServiceShape["postUserNode"] = Effect.fn(
    "TreeChatService.postUserNode",
  )(function* (input) {
    yield* assertEnabled;
    const trimmedText = input.text.trim();
    if (trimmedText.length === 0 && input.voice === undefined) {
      return yield* new TreeChatError({
        code: "invalid_request",
        message: "Tree Chat card text cannot be empty.",
      });
    }

    const now = DateTime.formatIso(yield* DateTime.now);
    const id = TreeNodeId.make(`tc-${yield* random.uuidV4()}`);
    const quote =
      input.quote === undefined || input.quote === null || input.quote.trim().length === 0
        ? null
        : input.quote.trim();
    const editedFromId = input.editedFromId ?? null;

    return yield* threadLocks.withLock(
      input.threadId,
      Effect.gen(function* () {
        const shell = yield* threadManagement.getThreadShell(input.threadId).pipe(
          Effect.mapError(
            (error) =>
              new TreeChatError({
                code: "internal",
                message: `Failed to inspect thread ${input.threadId}: ${String(error)}`,
              }),
          ),
        );
        if (shell !== null) {
          if (shell.deletedAt !== null) {
            return yield* new TreeChatError({
              code: "not_found",
              message: `Thread ${input.threadId} was not found.`,
            });
          }
          if (shell.archivedAt !== null) {
            return yield* new TreeChatError({
              code: "invalid_request",
              message: `Thread ${input.threadId} is archived.`,
            });
          }
        } else if (input.createThread === undefined || threadLaunch === undefined) {
          return yield* new TreeChatError({
            code: "not_found",
            message: `Thread ${input.threadId} was not found.`,
          });
        }

        const existing = yield* findTreeChatNodeByClientRequestId(
          sql,
          input.threadId,
          input.clientRequestId,
        );
        if (existing !== null) {
          return existing;
        }

        const parentIds = [...new Set(input.parentIds)];
        if (shell === null && (parentIds.length > 0 || editedFromId !== null)) {
          return yield* new TreeChatError({
            code: "invalid_request",
            message: "Creating a thread from Tree Chat requires a new root card.",
          });
        }
        const { parentNodes, byId } = yield* loadParentNodes(
          input.threadId,
          parentIds,
          editedFromId === null ? [] : [editedFromId],
        );

        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const voiceClaim =
              input.voice === undefined
                ? undefined
                : yield* claimTreeVoiceAttachment(input.threadId, input.voice);
            const releaseVoiceClaim =
              voiceClaim === undefined || voiceClaim.claimedPaths.length === 0
                ? Effect.void
                : AttachmentClaims.releaseClaimedAttachments(voiceClaim.claimedPaths).pipe(
                    Effect.provideService(FileSystem.FileSystem, fileSystem),
                  );

            const result = yield* insertTreeChatNode(sql, {
              id,
              threadId: input.threadId,
              parents: parentIds,
              role: "user",
              text: trimmedText,
              quote,
              sourceRunId: null,
              editedFromId,
              createdAt: now,
              clientRequestId: input.clientRequestId,
              ...(voiceClaim === undefined ? {} : { voice: voiceClaim.voice }),
            }).pipe(Effect.onError(() => releaseVoiceClaim));

            const editedFromNode =
              result.node.editedFromId === null ? undefined : byId.get(result.node.editedFromId);
            const prompt = formatTreeChatUserTriggerPrompt({
              node: result.node,
              parentNodes,
              editedFromNode,
            });
            const voiceAttachment: ReadonlyArray<ChatFileAttachment> =
              result.node.voice === undefined ? [] : [treeVoiceToFileAttachment(result.node.voice)];
            const rollback = deleteTreeChatUserNode(sql, {
              threadId: input.threadId,
              nodeId: result.node.id,
            }).pipe(Effect.andThen(releaseVoiceClaim), Effect.ignore);
            const commandId = CommandId.make(`fork:tree-chat:post:${result.node.id}`);
            const messageId = treeChatVoiceMessageId(result.node.id);

            if (shell !== null) {
              yield* threadManagement
                .dispatchToThread({
                  projectId: shell.projectId,
                  commandId,
                  threadId: input.threadId,
                  messageId,
                  text: prompt,
                  attachments: voiceAttachment,
                  mode: "auto",
                  createdBy: "user",
                  creationSource: "web",
                })
                .pipe(
                  Effect.onError(() => rollback),
                  Effect.mapError(
                    (error) =>
                      new TreeChatError({
                        code: "internal",
                        message: `Failed to trigger agent for Tree Chat card: ${error.message}`,
                      }),
                  ),
                );
            } else {
              const createThread = input.createThread!;
              const workspaceStrategy: ThreadLaunchService.ThreadLaunchWorkspaceStrategy =
                createThread.worktreePath !== null
                  ? {
                      type: "existing_worktree",
                      worktreePath: createThread.worktreePath,
                      ...(createThread.branch === null ? {} : { branch: createThread.branch }),
                    }
                  : {
                      type: "root",
                      ...(createThread.branch === null ? {} : { branch: createThread.branch }),
                    };
              yield* threadLaunch!
                .launch({
                  commandId,
                  threadId: input.threadId,
                  projectId: createThread.projectId,
                  title: createThread.title,
                  generateTitle: true,
                  modelSelection: createThread.modelSelection,
                  runtimeMode: createThread.runtimeMode,
                  interactionMode: createThread.interactionMode,
                  ...(createThread.group === undefined ? {} : { group: createThread.group }),
                  workspaceStrategy,
                  initialMessage: {
                    messageId,
                    text: prompt,
                    attachments: voiceAttachment,
                  },
                  createdBy: "user",
                  creationSource: "web",
                })
                .pipe(
                  Effect.onError(() =>
                    threadManagement.getThreadShell(input.threadId).pipe(
                      Effect.flatMap((committed) => (committed === null ? rollback : Effect.void)),
                      Effect.ignore,
                    ),
                  ),
                  Effect.mapError(
                    (error) =>
                      new TreeChatError({
                        code: "internal",
                        message: `Failed to create thread for Tree Chat card: ${error.message}`,
                      }),
                  ),
                );
            }

            yield* publishNodeAdded(input.threadId, result.node, result.latestSeq);
            return {
              node: result.node,
              latestSeq: result.latestSeq,
            };
          }),
        );
      }),
    );
  });

  const editUserNode: TreeChatServiceShape["editUserNode"] = Effect.fn(
    "TreeChatService.editUserNode",
  )(function* (input) {
    yield* assertEnabled;
    const trimmedText = input.text.trim();
    if (trimmedText.length === 0) {
      return yield* new TreeChatError({
        code: "invalid_request",
        message: "Tree Chat card text cannot be empty.",
      });
    }

    const shell = yield* requireActiveThreadShell(input.threadId);

    const updated = yield* threadLocks.withLock(
      input.threadId,
      Effect.gen(function* () {
        const result = yield* updateTreeChatUserNode(sql, {
          threadId: input.threadId,
          nodeId: input.nodeId,
          text: trimmedText,
        });
        if (result.changed) {
          yield* publishNodeUpdated(input.threadId, result.node, result.latestSeq);
        }
        return result;
      }),
    );

    if (updated.changed) {
      const { parentNodes } = yield* loadParentNodes(input.threadId, updated.node.parents);
      const prompt = formatTreeChatUserEditPrompt({
        node: updated.node,
        parentNodes,
        previousText: updated.previousText,
      });

      yield* threadManagement
        .dispatchToThread({
          projectId: shell.projectId,
          commandId: CommandId.make(
            `fork:tree-chat:edit:${input.threadId}:${input.clientRequestId}`,
          ),
          threadId: input.threadId,
          messageId: silentTriggerMessageId(
            MessageId.make(`tree-chat-edit:${updated.node.id}:${input.clientRequestId}`),
          ),
          text: prompt,
          attachments: [],
          mode: "auto",
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new TreeChatError({
                code: "internal",
                message: `Saved card ${updated.node.id}, but failed to trigger agent: ${error.message}`,
              }),
          ),
        );
    }

    return {
      node: updated.node,
      latestSeq: updated.latestSeq,
    };
  });

  const postAssistantNode: TreeChatServiceShape["postAssistantNode"] = Effect.fn(
    "TreeChatService.postAssistantNode",
  )(function* (input) {
    yield* assertEnabled;
    const trimmedText = input.text.trim();
    if (trimmedText.length === 0) {
      return yield* new TreeChatError({
        code: "invalid_request",
        message: "Tree Chat reply text cannot be empty.",
      });
    }
    const now = DateTime.formatIso(yield* DateTime.now);
    const id = TreeNodeId.make(`tc-${yield* random.uuidV4()}`);
    const quote =
      input.quote === undefined || input.quote === null || input.quote.trim().length === 0
        ? null
        : input.quote.trim();

    const inserted = yield* threadLocks.withLock(
      input.threadId,
      Effect.gen(function* () {
        const result = yield* insertTreeChatNode(sql, {
          id,
          threadId: input.threadId,
          parents: input.parentIds,
          role: "assistant",
          text: trimmedText,
          quote,
          sourceRunId: input.sourceRunId ?? null,
          editedFromId: null,
          createdAt: now,
          clientRequestId: input.clientRequestId ?? null,
        });
        if (result.created) {
          yield* publishNodeAdded(input.threadId, result.node, result.latestSeq);
        }
        return result;
      }),
    );

    return {
      node: inserted.node,
      latestSeq: inserted.latestSeq,
    };
  });

  const editNode: TreeChatServiceShape["editNode"] = Effect.fn("TreeChatService.editNode")(
    function* (input) {
      yield* assertEnabled;
      const updated = yield* threadLocks.withLock(
        input.threadId,
        Effect.gen(function* () {
          const result = yield* updateTreeChatNode(sql, {
            threadId: input.threadId,
            nodeId: input.nodeId,
            text: input.text,
            quote: input.quote,
            parentIds: input.parentIds,
            addParentIds: input.addParentIds,
            removeParentIds: input.removeParentIds,
          });
          if (result.changed) {
            yield* publishNodeUpdated(input.threadId, result.node, result.latestSeq);
          }
          return result;
        }),
      );

      return {
        node: updated.node,
        latestSeq: updated.latestSeq,
      };
    },
  );

  const deleteNodes: TreeChatServiceShape["deleteNodes"] = Effect.fn("TreeChatService.deleteNodes")(
    function* (input) {
      yield* assertEnabled;
      return yield* threadLocks.withLock(
        input.threadId,
        Effect.gen(function* () {
          const result = yield* deleteTreeChatNodes(sql, {
            threadId: input.threadId,
            nodeIds: input.nodeIds,
            cascade: input.cascade,
          });
          yield* publishNodesDeleted(
            input.threadId,
            result.deletedIds,
            result.updatedNodes,
            result.latestSeq,
          );
          return result;
        }),
      );
    },
  );

  const applyReaction = Effect.fn("TreeChatService.applyReaction")(function* (
    input: SetTreeChatReactionInput,
  ) {
    yield* assertEnabled;
    const now = DateTime.formatIso(yield* DateTime.now);
    return yield* threadLocks.withLock(
      input.threadId,
      Effect.gen(function* () {
        const result = yield* setTreeChatReaction(sql, {
          threadId: input.threadId,
          nodeId: input.nodeId,
          actor: input.actor,
          emoji: input.emoji,
          active: input.active,
          createdAt: now,
        });
        if (result.changed) {
          yield* publishNodeUpdated(input.threadId, result.node, result.latestSeq);
        }
        return result;
      }),
    );
  });

  const setReaction: TreeChatServiceShape["setReaction"] = Effect.fn("TreeChatService.setReaction")(
    function* (input) {
      const updated = yield* applyReaction(input);
      return {
        node: updated.node,
        latestSeq: updated.latestSeq,
      };
    },
  );

  const setUserReaction: TreeChatServiceShape["setUserReaction"] = Effect.fn(
    "TreeChatService.setUserReaction",
  )(function* (input) {
    yield* assertEnabled;
    const shell = yield* requireActiveThreadShell(input.threadId);
    const updated = yield* applyReaction({
      threadId: input.threadId,
      nodeId: input.nodeId,
      actor: "user",
      emoji: input.emoji,
      active: input.active,
    });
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
    return {
      node: updated.node,
      latestSeq: updated.latestSeq,
    };
  });

  const setDoneOverride: TreeChatServiceShape["setDoneOverride"] = Effect.fn(
    "TreeChatService.setDoneOverride",
  )(function* (input) {
    yield* assertEnabled;
    yield* requireActiveThreadShell(input.threadId);
    const updated = yield* threadLocks.withLock(
      input.threadId,
      Effect.gen(function* () {
        const result = yield* setTreeChatDoneOverride(sql, {
          threadId: input.threadId,
          nodeId: input.nodeId,
          doneOverride: input.doneOverride,
        });
        if (result.changed) {
          yield* publishNodeUpdated(input.threadId, result.node, result.latestSeq);
        }
        return result;
      }),
    );
    return {
      node: updated.node,
      latestSeq: updated.latestSeq,
    };
  });

  const deleteUserNode: TreeChatServiceShape["deleteUserNode"] = Effect.fn(
    "TreeChatService.deleteUserNode",
  )(function* (input) {
    yield* assertEnabled;
    yield* requireActiveThreadShell(input.threadId);
    return yield* threadLocks.withLock(
      input.threadId,
      Effect.gen(function* () {
        const res = yield* deleteTreeChatUserNode(sql, input);
        yield* publishNodesDeleted(input.threadId, res.deletedIds, res.updatedNodes, res.latestSeq);
        return res;
      }),
    );
  });

  const consolidateSubtree: TreeChatServiceShape["consolidateSubtree"] = Effect.fn(
    "TreeChatService.consolidateSubtree",
  )(function* (input) {
    yield* assertEnabled;
    const trimmedText = input.text.trim();
    if (!trimmedText) {
      return yield* new TreeChatError({
        code: "invalid_request",
        message: "Consolidated summary text cannot be empty.",
      });
    }
    const [now, uuid] = yield* Effect.all([DateTime.now, random.uuidV4()]);
    const res = yield* threadLocks.withLock(
      input.threadId,
      Effect.gen(function* () {
        const r = yield* consolidateTreeChatSubtree(sql, {
          id: TreeNodeId.make(`tc-${uuid}`),
          threadId: input.threadId,
          rootNodeId: input.rootNodeId,
          text: trimmedText,
          sourceRunId: input.sourceRunId ?? null,
          createdAt: DateTime.formatIso(now),
          clientRequestId: input.clientRequestId ?? null,
        });
        if (r.created) yield* publishSnapshot(yield* getTree(input.threadId));
        return r;
      }),
    );
    return { node: res.node, hiddenIds: res.hiddenIds, latestSeq: res.latestSeq };
  });

  const expandConsolidated: TreeChatServiceShape["expandConsolidated"] = Effect.fn(
    "TreeChatService.expandConsolidated",
  )(function* (input) {
    yield* assertEnabled;
    yield* requireActiveThreadShell(input.threadId);
    return yield* threadLocks.withLock(
      input.threadId,
      Effect.gen(function* () {
        const res = yield* expandConsolidatedTreeChatNode(sql, input);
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
        return yield* new TreeChatError({
          code: "invalid_request",
          message: `Action ${input.action} requires a nodeId.`,
        });
      }
      targetNode = visible.nodes.find((n) => n.id === input.nodeId);
      if (!targetNode) {
        return yield* new TreeChatError({
          code: "not_found",
          message: `Visible Tree Chat card ${input.nodeId} was not found.`,
        });
      }
      if (input.action === "card.consolidate_subtree") {
        subtreeIds = collectExclusiveSubtreeIds(visible.nodes, input.nodeId);
        if (subtreeIds.length < 2) {
          return yield* new TreeChatError({
            code: "invalid_request",
            message: `Card ${input.nodeId} has no visible exclusive descendants.`,
          });
        }
      }
    } else if (visible.nodes.length === 0) {
      return yield* new TreeChatError({
        code: "invalid_request",
        message: "Tree Chat canvas has no cards.",
      });
    }
    // Silent trigger on current thread: never spawns a new agent or adds a user card to the tree.
    yield* threadManagement
      .dispatchToThread({
        projectId: shell.projectId,
        commandId: CommandId.make(
          `fork:tree-chat:action:${input.action}:${input.threadId}:${input.clientRequestId}`,
        ),
        threadId: input.threadId,
        messageId: silentTriggerMessageId(
          MessageId.make(`tree-chat-action:${input.action}:${input.clientRequestId}`),
        ),
        text: formatTreeChatActionPrompt({
          action: input.action,
          targetNode,
          subtreeIds,
          visibleCardCount: visible.nodes.length,
        }),
        attachments: [],
        mode: "auto",
        createdBy: "user",
        creationSource: "web",
      })
      .pipe(
        Effect.mapError(
          (e) =>
            new TreeChatError({
              code: "internal",
              message: `Failed to trigger assistant for ${input.action}: ${e.message}`,
            }),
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
      yield* assertEnabled;
      const outline = buildTreeChatOutline({
        snapshot: yield* getTree(input.threadId),
        viewport: viewportByThreadId.get(input.threadId) ?? null,
        branchRootId: input.branchRootId,
        viewportOnly: input.viewportOnly,
      });
      if (input.branchRootId && !input.viewportOnly && outline.nodes.length === 0) {
        return yield* new TreeChatError({
          code: "not_found",
          message: `Visible Tree Chat card ${input.branchRootId} was not found.`,
        });
      }
      return outline;
    },
  );

  const exportMarkdown: TreeChatServiceShape["exportMarkdown"] = Effect.fn(
    "TreeChatService.exportMarkdown",
  )(function* (input) {
    yield* assertEnabled;
    const [snapshot, shell, now] = yield* Effect.all([
      getTree(input.threadId),
      threadManagement.getThreadShell(input.threadId).pipe(Effect.orElseSucceed(() => null)),
      DateTime.now,
    ]);
    const trimmedDir = input.outputDir?.trim() ?? "";
    if (trimmedDir && !path.isAbsolute(trimmedDir)) {
      return yield* new TreeChatError({
        code: "invalid_request",
        message: "outputDir must be an absolute directory path.",
      });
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
    yield* Effect.all([fileSystem.makeDirectory(targetDir, { recursive: true }), Effect.void]).pipe(
      Effect.andThen(
        Effect.all([
          fileSystem.writeFileString(visiblePath, rendered.visibleMarkdown),
          fileSystem.writeFileString(appendixPath, rendered.appendixMarkdown),
        ]),
      ),
      Effect.mapError(
        (e) =>
          new TreeChatError({
            code: "internal",
            message: `Failed to write export files: ${String(e)}`,
          }),
      ),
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
          Effect.gen(function* () {
            const touched = yield* touchTreeChatNodeSeq(sql, threadId, nodeId).pipe(
              Effect.orElseSucceed(() => null),
            );
            if (touched === null) return;
            yield* publishNodeUpdated(threadId, touched.node, touched.latestSeq);
          }),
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
  [TREE_CHAT_WS_METHODS.postUserNode]: (input: TreeChatPostUserNodeInput) =>
    treeChat.postUserNode(input),
  [TREE_CHAT_WS_METHODS.editUserNode]: (input: TreeChatEditUserNodeInput) =>
    treeChat.editUserNode(input),
  [TREE_CHAT_WS_METHODS.deleteUserNode]: (input: TreeChatDeleteUserNodeInput) =>
    treeChat.deleteUserNode(input),
  [TREE_CHAT_WS_METHODS.setReaction]: (input: TreeChatSetReactionInput) =>
    treeChat.setUserReaction(input),
  [TREE_CHAT_WS_METHODS.setDoneOverride]: (input: TreeChatSetDoneOverrideInput) =>
    treeChat.setDoneOverride(input),
  [TREE_CHAT_WS_METHODS.expandConsolidated]: (input: TreeChatExpandConsolidatedInput) =>
    treeChat.expandConsolidated(input),
  [TREE_CHAT_WS_METHODS.dispatchAction]: (input: TreeChatDispatchActionInput) =>
    treeChat.dispatchAction(input),
  [TREE_CHAT_WS_METHODS.reportViewport]: (input: TreeChatReportViewportInput) =>
    treeChat.reportViewport(input),
  [TREE_CHAT_WS_METHODS.subscribe]: (input: { readonly threadId: ThreadId }) =>
    treeChat.subscribe(input.threadId),
});
