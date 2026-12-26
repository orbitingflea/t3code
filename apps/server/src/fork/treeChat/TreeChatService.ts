import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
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
  TreeNodeId,
} from "@t3tools/contracts/fork/treeChat";
import { parseTreeChatVoiceNodeId } from "@t3tools/shared/fork/voiceTranscription";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../../serverActivation.ts";
import { isTreeChatPanelEnvEnabled } from "./treeChatCapability.ts";
import {
  makeTreeChatOutlineAndExport,
  type TreeChatExportResult,
  type TreeChatOutlineResult,
} from "./treeChatExport.ts";
import * as TreeChatStore from "./TreeChatStore.ts";
import { makeTreeChatUserDispatch } from "./TreeChatUserDispatch.ts";

const SUBSCRIBER_QUEUE_CAPACITY = 128;

type TreeEffect<A> = Effect.Effect<A, TreeChatError>;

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

interface MakeTreeChatServiceOptions {
  readonly isEnabled?: () => boolean;
}

export interface TreeChatServiceShape {
  readonly getTree: (
    threadId: ThreadId,
    options?: { readonly afterSeq?: number | undefined },
  ) => TreeEffect<TreeChatSnapshot>;
  readonly postUserNode: (
    input: TreeChatPostUserNodeInput,
  ) => TreeEffect<TreeChatPostUserNodeResult>;
  readonly editUserNode: (
    input: TreeChatEditUserNodeInput,
  ) => TreeEffect<TreeChatPostUserNodeResult>;
  readonly deleteUserNode: (
    input: TreeChatDeleteUserNodeInput,
  ) => TreeEffect<TreeChatDeleteUserNodeResult>;
  readonly postAssistantNode: (
    input: PostAssistantTreeNodeInput,
  ) => TreeEffect<TreeChatPostUserNodeResult>;
  readonly editNode: (
    input: TreeChatStore.UpdateTreeChatNodeInput,
  ) => TreeEffect<TreeChatPostUserNodeResult>;
  readonly deleteNodes: (
    input: TreeChatStore.DeleteTreeChatNodesInput,
  ) => TreeEffect<TreeChatStore.DeleteTreeChatNodesResult>;
  readonly setUserReaction: (
    input: TreeChatSetReactionInput,
  ) => TreeEffect<TreeChatPostUserNodeResult>;
  readonly setReaction: (input: SetTreeChatReactionInput) => TreeEffect<TreeChatPostUserNodeResult>;
  readonly setDoneOverride: (
    input: TreeChatSetDoneOverrideInput,
  ) => TreeEffect<TreeChatPostUserNodeResult>;
  readonly consolidateSubtree: (input: {
    readonly threadId: ThreadId;
    readonly rootNodeId: TreeNodeId;
    readonly text: string;
    readonly sourceRunId?: RunId | null | undefined;
    readonly clientRequestId?: string | null | undefined;
  }) => TreeEffect<{
    readonly node: TreeChatNode;
    readonly hiddenIds: ReadonlyArray<TreeNodeId>;
    readonly latestSeq: number;
  }>;
  readonly expandConsolidated: (
    input: TreeChatExpandConsolidatedInput,
  ) => TreeEffect<TreeChatExpandConsolidatedResult>;
  readonly dispatchAction: (
    input: TreeChatDispatchActionInput,
  ) => TreeEffect<TreeChatDispatchActionResult>;
  readonly reportViewport: (
    input: TreeChatReportViewportInput,
  ) => TreeEffect<TreeChatReportViewportResult>;
  readonly getOutline: (input: {
    readonly threadId: ThreadId;
    readonly branchRootId?: TreeNodeId | undefined;
    readonly viewportOnly?: boolean | undefined;
  }) => TreeEffect<TreeChatOutlineResult>;
  readonly exportMarkdown: (input: {
    readonly threadId: ThreadId;
    readonly outputDir?: string | undefined;
    readonly filePrefix?: string | undefined;
  }) => TreeEffect<TreeChatExportResult>;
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

const makeTreeChatService = Effect.fn("TreeChatService.make")(function* (
  options?: MakeTreeChatServiceOptions,
) {
  const sql = yield* SqlClient.SqlClient;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  const orchestrator = Option.getOrUndefined(
    yield* Effect.serviceOption(Orchestrator.OrchestratorV2),
  );
  const isEnabled = options?.isEnabled ?? isTreeChatPanelEnvEnabled;

  const store = TreeChatStore.makeTreeChatStore(sql);
  const threadLocks = yield* KeyedLock.make<ThreadId>();
  const subscribersByThread = new Map<ThreadId, Set<Queue.Queue<TreeChatStreamEvent>>>();

  // Untraced: per-event fanout runs inside an enclosing write or listener span.
  const publish = Effect.fnUntraced(function* (threadId: ThreadId, event: TreeChatStreamEvent) {
    const subscribers = subscribersByThread.get(threadId);
    if (subscribers === undefined || subscribers.size === 0) return;
    for (const queue of subscribers) yield* Queue.offer(queue, event);
  });

  const publishNode = (
    type: "node.added" | "node.updated",
    { node, latestSeq }: TreeChatStore.TreeChatNodeWrite,
  ) => publish(node.threadId, { type, threadId: node.threadId, node, latestSeq });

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
        Effect.tap((result) => publish(threadId, { type: "nodes.deleted", threadId, ...result })),
        Effect.uninterruptible,
      ),
    );

  const assertEnabled = Effect.suspend(() =>
    isEnabled() ? Effect.void : Effect.fail(disabledError),
  );
  const newNodeId = random.uuidV4().pipe(Effect.map((uuid) => TreeNodeId.make(`tc-${uuid}`)));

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

  const readSnapshot = Effect.fn("TreeChatService.readSnapshot")(function* (
    threadId: ThreadId,
    getOptions?: { readonly afterSeq?: number | undefined },
  ) {
    const [nodes, latestSeq, records] = yield* Effect.all([
      store.listNodes(threadId, getOptions),
      store.getLatestSeq(threadId),
      threadManagement
        .getThreadRecords(threadId, ["turnItems"], { turnItemTypes: ["compaction"] })
        .pipe(Effect.orElseSucceed(() => null)),
    ]);
    const compactions: ReadonlyArray<TreeChatCompactionBoundary> =
      records === null
        ? []
        : records.turnItems
            .filter((item) => item.type === "compaction")
            .map((item) => ({
              id: item.id,
              createdAt: DateTime.formatIso(item.completedAt ?? item.startedAt ?? item.updatedAt),
              summary: item.summary ?? null,
            }));
    return { threadId, nodes, compactions, latestSeq } satisfies TreeChatSnapshot;
  });

  const getTree = Effect.fn("TreeChatService.getTree")(function* (
    threadId: ThreadId,
    getOptions?: { readonly afterSeq?: number | undefined },
  ) {
    yield* assertEnabled;
    yield* readVisibleThreadShell(threadId);
    return yield* readSnapshot(threadId, getOptions);
  });

  const userDispatch = yield* makeTreeChatUserDispatch({
    store,
    threadLocks,
    assertEnabled,
    newNodeId,
    readThreadShell,
    requireActiveThreadShell,
    getTree: (threadId) => getTree(threadId),
    publishNode,
  });

  const outlineAndExport = yield* makeTreeChatOutlineAndExport({
    assertEnabled,
    getTree: (threadId) => getTree(threadId),
  });

  const postAssistantNode = Effect.fn("TreeChatService.postAssistantNode")(function* (
    input: PostAssistantTreeNodeInput,
  ) {
    yield* assertEnabled;
    const text = input.text.trim();
    if (text.length === 0) {
      return yield* TreeChatStore.treeChatInvalid("Tree Chat reply text cannot be empty.");
    }
    return nodeResult(
      yield* writeNode(
        "node.added",
        input.threadId,
        store.insertNode({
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

  const editNode = Effect.fn("TreeChatService.editNode")(function* (
    input: TreeChatStore.UpdateTreeChatNodeInput,
  ) {
    yield* assertEnabled;
    return nodeResult(yield* writeNode("node.updated", input.threadId, store.updateNode(input)));
  });

  const deleteNodes = Effect.fn("TreeChatService.deleteNodes")(function* (
    input: TreeChatStore.DeleteTreeChatNodesInput,
  ) {
    yield* assertEnabled;
    return yield* deleteAndPublish(input.threadId, store.deleteNodes(input));
  });

  const applyReaction = Effect.fn("TreeChatService.applyReaction")(function* (
    input: SetTreeChatReactionInput,
  ) {
    return yield* writeNode(
      "node.updated",
      input.threadId,
      store.setReaction({ ...input, createdAt: DateTime.formatIso(yield* DateTime.now) }),
    );
  });

  const setReaction = Effect.fn("TreeChatService.setReaction")(function* (
    input: SetTreeChatReactionInput,
  ) {
    yield* assertEnabled;
    return nodeResult(yield* applyReaction(input));
  });

  const setUserReaction = Effect.fn("TreeChatService.setUserReaction")(function* (
    input: TreeChatSetReactionInput,
  ) {
    yield* assertEnabled;
    const shell = yield* requireActiveThreadShell(input.threadId);
    const updated = yield* applyReaction({ ...input, actor: "user" });
    if (updated.changed) {
      yield* userDispatch.enqueueReactionFyi({
        shell,
        node: updated.node,
        emoji: input.emoji,
        active: input.active,
      });
    }
    return nodeResult(updated);
  });

  const setDoneOverride = Effect.fn("TreeChatService.setDoneOverride")(function* (
    input: TreeChatSetDoneOverrideInput,
  ) {
    yield* assertEnabled;
    yield* requireActiveThreadShell(input.threadId);
    return nodeResult(
      yield* writeNode("node.updated", input.threadId, store.setDoneOverride(input)),
    );
  });

  const deleteUserNode = Effect.fn("TreeChatService.deleteUserNode")(function* (
    input: TreeChatDeleteUserNodeInput,
  ) {
    yield* assertEnabled;
    yield* requireActiveThreadShell(input.threadId);
    return yield* deleteAndPublish(input.threadId, store.deleteUserNode(input));
  });

  const publishSnapshotFor = (threadId: ThreadId) =>
    readSnapshot(threadId).pipe(
      Effect.flatMap((snapshot) => publish(threadId, { type: "snapshot", snapshot })),
    );

  const consolidateSubtree = Effect.fn("TreeChatService.consolidateSubtree")(function* (input: {
    readonly threadId: ThreadId;
    readonly rootNodeId: TreeNodeId;
    readonly text: string;
    readonly sourceRunId?: RunId | null | undefined;
    readonly clientRequestId?: string | null | undefined;
  }) {
    yield* assertEnabled;
    yield* requireActiveThreadShell(input.threadId);
    return yield* threadLocks.withLock(
      input.threadId,
      Effect.gen(function* () {
        const { node, hiddenIds, latestSeq, changed } = yield* store.consolidateSubtree({
          id: yield* newNodeId,
          threadId: input.threadId,
          rootNodeId: input.rootNodeId,
          text: input.text,
          sourceRunId: input.sourceRunId ?? null,
          createdAt: DateTime.formatIso(yield* DateTime.now),
          clientRequestId: input.clientRequestId ?? null,
        });
        if (changed) yield* publishSnapshotFor(input.threadId);
        return { node, hiddenIds, latestSeq };
      }).pipe(Effect.uninterruptible),
    );
  });

  const expandConsolidated = Effect.fn("TreeChatService.expandConsolidated")(function* (
    input: TreeChatExpandConsolidatedInput,
  ) {
    yield* assertEnabled;
    yield* requireActiveThreadShell(input.threadId);
    return yield* threadLocks.withLock(
      input.threadId,
      Effect.gen(function* () {
        const res = yield* store.expandConsolidated(input);
        yield* publishSnapshotFor(input.threadId);
        return res;
      }).pipe(Effect.uninterruptible),
    );
  });

  const subscribe: TreeChatServiceShape["subscribe"] = (threadId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* assertEnabled;
        const { queue, initial } = yield* Effect.acquireRelease(
          threadLocks.withLock(
            threadId,
            Effect.gen(function* () {
              const initial = yield* getTree(threadId);
              const queue = yield* Queue.sliding<TreeChatStreamEvent>(SUBSCRIBER_QUEUE_CAPACITY);
              const subs = subscribersByThread.get(threadId) ?? new Set();
              subs.add(queue);
              subscribersByThread.set(threadId, subs);
              return { queue, initial };
            }),
          ),
          ({ queue }) =>
            Effect.sync(() => {
              const subs = subscribersByThread.get(threadId);
              subs?.delete(queue);
              if (subs?.size === 0) subscribersByThread.delete(threadId);
            }).pipe(Effect.andThen(Queue.shutdown(queue))),
        );
        return Stream.concat(
          Stream.succeed<TreeChatStreamEvent>({ type: "snapshot", snapshot: initial }),
          Stream.fromQueue(queue),
        );
      }),
    );

  if (orchestrator !== undefined) {
    const voiceTranscriptUpdates = yield* KeyedLock.makeRunner<ThreadId>();
    const syncVoiceTranscriptUpdate = Effect.fn("TreeChatService.syncVoiceTranscriptUpdate")(
      function* (threadId: ThreadId, nodeId: TreeNodeId) {
        yield* threadLocks.withLock(
          threadId,
          store.touchNodeSeq(threadId, nodeId).pipe(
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
        return nodeId === null
          ? Effect.void
          : voiceTranscriptUpdates.run(
              event.threadId,
              syncVoiceTranscriptUpdate(event.threadId, nodeId),
            );
      }),
    );
  }

  return TreeChatService.of({
    getTree,
    postUserNode: userDispatch.postUserNode,
    editUserNode: userDispatch.editUserNode,
    deleteUserNode,
    postAssistantNode,
    editNode,
    deleteNodes,
    setUserReaction,
    setReaction,
    setDoneOverride,
    consolidateSubtree,
    expandConsolidated,
    dispatchAction: userDispatch.dispatchAction,
    ...outlineAndExport,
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
