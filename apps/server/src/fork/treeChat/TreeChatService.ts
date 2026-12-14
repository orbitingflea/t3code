import {
  CommandId,
  MessageId,
  silentTriggerMessageId,
  TREE_CHAT_DELETE_TOOL_NAME,
  TREE_CHAT_EDIT_TOOL_NAME,
  TREE_CHAT_REACT_TOOL_NAME,
  TREE_CHAT_REPLY_TOOL_NAME,
  TreeChatError,
  TreeNodeId,
  type RunId,
  type ThreadId,
  type TreeChatCompactionBoundary,
  type TreeChatEditUserNodeInput,
  type TreeChatNode,
  type TreeChatPostUserNodeInput,
  type TreeChatPostUserNodeResult,
  type TreeChatReactionEmoji,
  type TreeChatSetDoneOverrideInput,
  type TreeChatSetReactionInput,
  type TreeChatSnapshot,
  type TreeChatStreamEvent,
  type TreeNodeRole,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import {
  canForwardFyiToThread,
  forwardFyi,
  FyiForwardCommand,
} from "../threadSend/fyiForwarder.ts";
import { isTreeChatPanelEnvEnabled } from "./treeChatCapability.ts";
import {
  deleteTreeChatNodes,
  ensureTreeChatSchema,
  getTreeChatLatestSeq,
  getTreeChatNodesByIds,
  insertTreeChatNode,
  listTreeChatNodes,
  setTreeChatDoneOverride,
  setTreeChatReaction,
  updateTreeChatNode,
  updateTreeChatUserNode,
} from "./TreeChatStore.ts";

const PARENT_EXCERPT_MAX_CHARS = 240;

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
      lines.push(`Parent \`${parent.id}\` (${parent.role}): "${excerptText(parent.text)}"`);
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
  lines.push(input.node.text);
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
      lines.push(`Parent \`${parent.id}\` (${parent.role}): "${excerptText(parent.text)}"`);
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
  return `[Tree Chat] User ${verb} card \`${input.node.id}\` (${input.node.role}): "${excerptText(input.node.text)}"`;
}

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
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  const serverConfig = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerConfig.ServerConfig),
  );
  const processRunner = Option.getOrUndefined(
    yield* Effect.serviceOption(ProcessRunner.ProcessRunner),
  );
  const providerRegistry = Option.getOrUndefined(
    yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
  );
  const bootFyiForwardCommand = yield* FyiForwardCommand;
  const isEnabled = options?.isEnabled ?? isTreeChatPanelEnvEnabled;

  yield* ensureTreeChatSchema(sql);

  const writeSemaphore = yield* Semaphore.make(1);
  const events =
    yield* PubSub.sliding<Exclude<TreeChatStreamEvent, { readonly type: "snapshot" }>>(128);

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

  const postUserNode: TreeChatServiceShape["postUserNode"] = Effect.fn(
    "TreeChatService.postUserNode",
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
    const now = DateTime.formatIso(yield* DateTime.now);
    const id = TreeNodeId.make(`tc-${yield* random.uuidV4()}`);
    const quote =
      input.quote === undefined || input.quote === null || input.quote.trim().length === 0
        ? null
        : input.quote.trim();
    const editedFromId = input.editedFromId ?? null;

    const inserted = yield* writeSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const result = yield* insertTreeChatNode(sql, {
          id,
          threadId: input.threadId,
          parents: input.parentIds,
          role: "user",
          text: trimmedText,
          quote,
          sourceRunId: null,
          editedFromId,
          createdAt: now,
          clientRequestId: input.clientRequestId,
        });
        if (result.created) {
          yield* publishNodeAdded(input.threadId, result.node, result.latestSeq);
        }
        return result;
      }),
    );

    const { parentNodes, byId } = yield* loadParentNodes(
      input.threadId,
      inserted.node.parents,
      inserted.node.editedFromId === null ? [] : [inserted.node.editedFromId],
    );
    const editedFromNode =
      inserted.node.editedFromId === null ? undefined : byId.get(inserted.node.editedFromId);

    const prompt = formatTreeChatUserTriggerPrompt({
      node: inserted.node,
      parentNodes,
      editedFromNode,
    });

    yield* threadManagement
      .sendToThread({
        projectId: shell.projectId,
        commandId: CommandId.make(`fork:tree-chat:post:${input.threadId}:${input.clientRequestId}`),
        threadId: input.threadId,
        messageId: silentTriggerMessageId(MessageId.make(`tree-chat:${inserted.node.id}`)),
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
              message: `Saved card ${inserted.node.id}, but failed to trigger agent: ${error.message}`,
            }),
        ),
      );

    return {
      node: inserted.node,
      latestSeq: inserted.latestSeq,
    };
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

    const updated = yield* writeSemaphore.withPermits(1)(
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
        .sendToThread({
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

    const inserted = yield* writeSemaphore.withPermits(1)(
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
      const updated = yield* writeSemaphore.withPermits(1)(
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
      return yield* writeSemaphore.withPermits(1)(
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
    return yield* writeSemaphore.withPermits(1)(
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
      serverConfig !== undefined &&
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
    const updated = yield* writeSemaphore.withPermits(1)(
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

  const subscribe: TreeChatServiceShape["subscribe"] = (threadId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* assertEnabled;
        const { subscription, initial } = yield* writeSemaphore.withPermits(1)(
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
          Stream.filter((event) => event.threadId === threadId),
        );
        return Stream.concat(Stream.succeed(initialEvent), liveEvents);
      }),
    );

  return TreeChatService.of({
    getTree,
    postUserNode,
    editUserNode,
    postAssistantNode,
    editNode,
    deleteNodes,
    setUserReaction,
    setReaction,
    setDoneOverride,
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
  postAssistantNode: failDisabled,
  editNode: failDisabled,
  deleteNodes: failDisabled,
  setUserReaction: failDisabled,
  setReaction: failDisabled,
  setDoneOverride: failDisabled,
  subscribe: () => Stream.fail(disabledError),
});

export const orUnavailable: Effect.Effect<TreeChatServiceShape> = Effect.serviceOption(
  TreeChatService,
).pipe(Effect.map(Option.getOrElse(() => unavailableService)));
