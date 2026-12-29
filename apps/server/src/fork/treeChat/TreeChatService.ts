import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  TREE_CHAT_WS_METHODS,
  type TreeChatDeleteUserNodeInput,
  type TreeChatDeleteUserNodeResult,
  type TreeChatDispatchActionInput,
  type TreeChatDispatchActionResult,
  type TreeChatEditUserNodeInput,
  type TreeChatError,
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
  type TreeNodeId,
} from "@t3tools/contracts/fork/treeChat";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import { isTreeChatPanelEnvEnabled } from "./treeChatCapability.ts";
import {
  buildTreeChatOutline,
  renderTreeChatExportMarkdown,
  type TreeChatOutlineResult,
} from "./treeChatExport.ts";
import * as TreeChatStore from "./TreeChatStore.ts";
import * as TreeChatThread from "./TreeChatThread.ts";
import * as TreeChatUserDispatch from "./TreeChatUserDispatch.ts";

const MAX_TRACKED_VIEWPORT_THREADS = 256;
const MAX_REPORTED_VISIBLE_NODES = 512;

const sanitizeExportFilePrefix = (raw: string): string =>
  raw
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 96) || "design-tree";

interface PostAssistantTreeNodeInput {
  readonly threadId: ThreadId;
  readonly parentIds: ReadonlyArray<TreeNodeId>;
  readonly text: string;
  readonly quote?: string | null | undefined;
  readonly sourceRunId?: RunId | null | undefined;
  readonly clientRequestId?: string | null | undefined;
}

type SetTreeChatReactionInput = TreeChatSetReactionInput & {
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
    readonly output?:
      | {
          readonly dir: string;
          readonly write: (
            entries: ReadonlyArray<readonly [string, string]>,
          ) => Effect.Effect<ReadonlyArray<number>, TreeChatError>;
        }
      | undefined;
    readonly filePrefix?: string | undefined;
  }) => Effect.Effect<
    ReturnType<typeof renderTreeChatExportMarkdown> & {
      readonly visiblePath: string;
      readonly appendixPath: string;
      readonly visibleBytes: number;
      readonly appendixBytes: number;
    },
    TreeChatError
  >;
  readonly subscribe: (threadId: ThreadId) => Stream.Stream<TreeChatStreamEvent, TreeChatError>;
}

export class TreeChatService extends Context.Service<TreeChatService, TreeChatServiceShape>()(
  "t3/fork/treeChat/TreeChatService",
) {}

interface MakeTreeChatServiceOptions {
  readonly isEnabled?: () => boolean;
}

const makeTreeChatService = Effect.fn("TreeChatService.make")(function* (
  options?: MakeTreeChatServiceOptions,
) {
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const threads = yield* TreeChatThread.make(options?.isEnabled ?? isTreeChatPanelEnvEnabled);
  const dispatch = yield* TreeChatUserDispatch.make(threads);
  const { assertEnabled, getTree, requireActiveThreadShell, writeNode } = threads;
  const viewportByThreadId = new Map<ThreadId, TreeChatViewportState>();

  const postAssistantNode: TreeChatServiceShape["postAssistantNode"] = Effect.fn(
    "TreeChatService.postAssistantNode",
  )(function* (input) {
    yield* assertEnabled;
    const text = input.text.trim();
    if (text.length === 0) {
      return yield* TreeChatStore.treeChatInvalid("Tree Chat reply text cannot be empty.");
    }
    return TreeChatThread.nodeResult(
      yield* writeNode(
        "node.added",
        input.threadId,
        TreeChatStore.insertTreeChatNode(sql, {
          id: yield* threads.newNodeId,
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
      return TreeChatThread.nodeResult(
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
      return yield* threads.deleteAndPublish(
        input.threadId,
        TreeChatStore.deleteTreeChatNodes(sql, input),
      );
    },
  );

  const setDoneOverride: TreeChatServiceShape["setDoneOverride"] = Effect.fn(
    "TreeChatService.setDoneOverride",
  )(function* (input) {
    yield* assertEnabled;
    yield* requireActiveThreadShell(input.threadId);
    return TreeChatThread.nodeResult(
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
    return yield* threads.deleteAndPublish(
      input.threadId,
      TreeChatStore.deleteTreeChatUserNode(sql, input),
    );
  });

  const consolidateSubtree: TreeChatServiceShape["consolidateSubtree"] = Effect.fn(
    "TreeChatService.consolidateSubtree",
  )(function* (input) {
    yield* assertEnabled;
    return yield* threads.threadLocks.withLock(
      input.threadId,
      Effect.gen(function* () {
        const { node, hiddenIds, latestSeq, changed } =
          yield* TreeChatStore.consolidateTreeChatSubtree(sql, {
            id: yield* threads.newNodeId,
            threadId: input.threadId,
            rootNodeId: input.rootNodeId,
            text: input.text,
            sourceRunId: input.sourceRunId ?? null,
            createdAt: DateTime.formatIso(yield* DateTime.now),
            clientRequestId: input.clientRequestId ?? null,
          });
        if (changed) yield* threads.publishSnapshot(input.threadId);
        return { node, hiddenIds, latestSeq };
      }),
    );
  });

  const expandConsolidated: TreeChatServiceShape["expandConsolidated"] = Effect.fn(
    "TreeChatService.expandConsolidated",
  )(function* (input) {
    yield* assertEnabled;
    yield* requireActiveThreadShell(input.threadId);
    return yield* threads.threadLocks.withLock(
      input.threadId,
      Effect.gen(function* () {
        const res = yield* TreeChatStore.expandConsolidatedTreeChatNode(sql, input);
        yield* threads.publishSnapshot(input.threadId);
        return res;
      }),
    );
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
      if (input.branchRootId && input.viewportOnly) {
        return yield* TreeChatStore.treeChatInvalid("Choose either branchRootId or viewportOnly.");
      }
      const outline = buildTreeChatOutline({
        ...input,
        snapshot: yield* getTree(input.threadId),
        viewport: viewportByThreadId.get(input.threadId) ?? null,
      });
      if (input.branchRootId && outline.nodes.length === 0) {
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
      threads.readVisibleThreadShell(input.threadId),
      DateTime.now,
    ]);
    const { output } = input;
    const targetDir = output?.dir ?? path.join(serverConfig.baseDir, "exports", "tree-chat");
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
    const entries = [
      [visiblePath, rendered.visibleMarkdown],
      [appendixPath, rendered.appendixMarkdown],
    ] as const;
    const writtenBytes = output
      ? yield* output.write(entries)
      : yield* fileSystem.makeDirectory(targetDir, { recursive: true }).pipe(
          Effect.andThen(
            Effect.forEach(entries, ([file, contents]) =>
              fileSystem
                .writeFileString(file, contents)
                .pipe(Effect.as(Buffer.byteLength(contents, "utf8"))),
            ),
          ),
          Effect.mapError(() => TreeChatThread.internalError("Failed to write export files.")),
        );
    return {
      ...rendered,
      visiblePath,
      appendixPath,
      visibleBytes: writtenBytes[0] ?? Buffer.byteLength(rendered.visibleMarkdown, "utf8"),
      appendixBytes: writtenBytes[1] ?? Buffer.byteLength(rendered.appendixMarkdown, "utf8"),
    };
  });

  return TreeChatService.of({
    getTree,
    ...dispatch,
    deleteUserNode,
    postAssistantNode,
    editNode,
    deleteNodes,
    setDoneOverride,
    consolidateSubtree,
    expandConsolidated,
    reportViewport,
    getOutline,
    exportMarkdown,
    subscribe: threads.subscribe,
  });
});

export const layer = Layer.effect(TreeChatService, makeTreeChatService());

export const layerWithOptions = (options: MakeTreeChatServiceOptions) =>
  Layer.effect(TreeChatService, makeTreeChatService(options));

const failDisabled = () => Effect.fail(TreeChatThread.disabledError);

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
  subscribe: () => Stream.fail(TreeChatThread.disabledError),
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
