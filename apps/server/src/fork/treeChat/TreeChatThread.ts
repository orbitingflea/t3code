import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type TreeChatCompactionBoundary,
  TreeChatError,
  type TreeChatStreamEvent,
  TreeNodeId,
} from "@t3tools/contracts/fork/treeChat";
import { parseTreeChatVoiceNodeId } from "@t3tools/shared/fork/voiceTranscription";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../../serverActivation.ts";
import type { TreeChatServiceShape } from "./TreeChatService.ts";
import * as TreeChatStore from "./TreeChatStore.ts";

export const disabledError = new TreeChatError({
  code: "disabled",
  message: "Tree Chat panel is disabled on this server.",
});

export const internalError = (message: string) => new TreeChatError({ code: "internal", message });

export const nodeResult = ({ node, latestSeq }: TreeChatStore.TreeChatNodeWrite) => ({
  node,
  latestSeq,
});

export const make = Effect.fn("TreeChatService.makeThreads")(function* (isEnabled: () => boolean) {
  const sql = yield* SqlClient.SqlClient;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  const orchestrator = Option.getOrUndefined(
    yield* Effect.serviceOption(Orchestrator.OrchestratorV2),
  );

  const threadLocks = yield* KeyedLock.make<ThreadId>();
  const events = yield* PubSub.sliding<TreeChatStreamEvent>(128);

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

  const publishSnapshot = (threadId: ThreadId) =>
    getTree(threadId).pipe(
      Effect.flatMap((snapshot) => PubSub.publish(events, { type: "snapshot", snapshot })),
    );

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

  return {
    assertEnabled,
    readVisibleThreadShell,
    readThreadShell,
    requireActiveThreadShell,
    getTree,
    subscribe,
    newNodeId,
    writeNode,
    publishNode,
    deleteAndPublish,
    threadLocks,
    publishSnapshot,
  };
});

export type TreeChatThreads = Effect.Success<ReturnType<typeof make>>;
