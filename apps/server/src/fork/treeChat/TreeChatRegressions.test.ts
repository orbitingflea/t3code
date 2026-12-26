import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { TreeChatStreamEvent } from "@t3tools/contracts/fork/treeChat";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import { FyiForwardCommand } from "../threadSend/fyiForwarder.ts";
import { attachSqlClient } from "../workerThreadPrune/sealedWorkerThreads.ts";
import * as TreeChatService from "./TreeChatService.ts";

const projectId = ProjectId.make("proj-tree-reg");
const threadId = ThreadId.make("thread-tree-reg-1");
const otherThreadId = ThreadId.make("thread-tree-reg-2");

function makeRegressionLayer(options?: {
  readonly deletedThreads?: ReadonlySet<ThreadId>;
  readonly archivedThreads?: ReadonlySet<ThreadId>;
  readonly dispatchToThread?: ThreadManagementService.ThreadManagementService["Service"]["dispatchToThread"];
  readonly onFyiRun?: () => void;
  readonly seedPrunedWorker?: boolean;
}) {
  const now = DateTime.makeUnsafe("2026-12-26T00:00:00.000Z");
  const codexInstanceId = ProviderInstanceId.make("codex");
  const sqliteLayer = Sqlite.layerMemory.pipe(
    Layer.tap((context) => {
      if (!options?.seedPrunedWorker) return Effect.void;
      const sql = Context.get(context, SqlClient.SqlClient);
      return sql`
        INSERT INTO fork_pruned_worker_threads (thread_id, pruned_at)
        VALUES (${threadId}, '2026-12-26T00:00:00.000Z')
      `;
    }),
  );

  const threadManagementLayer = Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = {
        getThreadShell: (id: ThreadId) =>
          Effect.succeed(
            id === threadId || id === otherThreadId
              ? ({
                  id,
                  projectId,
                  providerInstanceId: codexInstanceId,
                  deletedAt: options?.deletedThreads?.has(id) ? now : null,
                  archivedAt: options?.archivedThreads?.has(id) ? now : null,
                  handoff: null,
                  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
                  creationSource: "web",
                } as unknown as Effect.Success<
                  ReturnType<
                    ThreadManagementService.ThreadManagementService["Service"]["getThreadShell"]
                  >
                >)
              : null,
          ),
        getThreadRecords: (id: ThreadId) =>
          Effect.succeed({
            thread: { id, projectId },
            turnItems: [],
          } as unknown as Effect.Success<
            ReturnType<
              ThreadManagementService.ThreadManagementService["Service"]["getThreadRecords"]
            >
          >),
        dispatchToThread: (input: ThreadManagementService.ThreadManagementSendInput) =>
          options?.dispatchToThread
            ? options.dispatchToThread(input)
            : Effect.succeed({
                dispatch: { sequence: 1, storedEvents: [] },
                mode: input.mode,
              }),
      } as unknown as ThreadManagementService.ThreadManagementService["Service"];
      attachSqlClient(service, sql);
      return service;
    }),
  );

  const processRunnerLayer =
    options?.onFyiRun === undefined
      ? Layer.empty
      : Layer.mergeAll(
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: () => {
              options.onFyiRun?.();
              return Effect.succeed({
                stdout: "",
                stderr: "",
                code: 0 as ProcessRunner.ProcessRunOutput["code"],
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              });
            },
          }),
          Layer.succeed(HostProcess.Environment, { PATH: "/usr/bin" }),
          Layer.succeed(FyiForwardCommand, "/usr/bin/fyi-forward"),
        );

  const core = Layer.mergeAll(
    threadManagementLayer,
    CommandReceiptStore.layer,
    ServerConfig.layerTest("/tmp/t3-tree-reg-test", "/tmp/t3-tree-reg-test").pipe(
      Layer.provide(NodeServices.layer),
    ),
    DocumentText.layer.pipe(Layer.provide(NodeServices.layer)),
    NodeCrypto.layer,
    NodeServices.layer,
    processRunnerLayer,
  ).pipe(Layer.provideMerge(sqliteLayer));

  return TreeChatService.layerWithOptions({ isEnabled: () => true }).pipe(Layer.provideMerge(core));
}

it.effect(
  "bumps updated_seq consistently across mutations for afterSeq reads and computes latestSeq from COALESCE(updated_seq, seq)",
  () =>
    Effect.gen(function* () {
      const s = yield* TreeChatService.TreeChatService;
      const sql = yield* SqlClient.SqlClient;

      const root = yield* s.postUserNode({
        threadId,
        parentIds: [],
        text: "Root",
        clientRequestId: "seq-u1",
      });
      const child = yield* s.postAssistantNode({
        threadId,
        parentIds: [root.node.id],
        text: "Child",
      });
      const otherRoot = yield* s.postAssistantNode({
        threadId,
        parentIds: [],
        text: "Other root",
      });

      // 1. User edit bumps updated_seq -> visible via afterSeq.
      const beforeUserEdit = otherRoot.latestSeq;
      const editedUser = yield* s.editUserNode({
        threadId,
        nodeId: root.node.id,
        text: "Root edited",
        clientRequestId: "seq-u1-edit",
      });
      expect(editedUser.latestSeq).toBeGreaterThan(beforeUserEdit);
      expect(
        (yield* s.getTree(threadId, { afterSeq: beforeUserEdit })).nodes.map((n) => n.id),
      ).toEqual([root.node.id]);

      // 2. Reaction bumps updated_seq -> visible via afterSeq.
      const beforeReact = editedUser.latestSeq;
      const reacted = yield* s.setReaction({
        threadId,
        nodeId: child.node.id,
        actor: "assistant",
        emoji: "👍",
        active: true,
      });
      expect(reacted.latestSeq).toBeGreaterThan(beforeReact);
      expect(
        (yield* s.getTree(threadId, { afterSeq: beforeReact })).nodes.map((n) => n.id),
      ).toEqual([child.node.id]);

      // 3. Done override bumps updated_seq -> visible via afterSeq.
      const beforeDone = reacted.latestSeq;
      const done = yield* s.setDoneOverride({
        threadId,
        nodeId: child.node.id,
        doneOverride: "done",
      });
      expect(done.latestSeq).toBeGreaterThan(beforeDone);
      expect((yield* s.getTree(threadId, { afterSeq: beforeDone })).nodes.map((n) => n.id)).toEqual(
        [child.node.id],
      );

      // 4. Parent-only editNode bumps updated_seq -> visible via afterSeq.
      const beforeParentEdit = done.latestSeq;
      const reparented = yield* s.editNode({
        threadId,
        nodeId: child.node.id,
        addParentIds: [otherRoot.node.id],
      });
      expect(reparented.latestSeq).toBeGreaterThan(beforeParentEdit);
      expect(
        (yield* s.getTree(threadId, { afterSeq: beforeParentEdit })).nodes.map((n) => n.id),
      ).toEqual([child.node.id]);

      // 5. Rewired card during delete bumps updated_seq -> visible via afterSeq.
      const beforeDelete = reparented.latestSeq;
      const deleted = yield* s.deleteNodes({ threadId, nodeIds: [otherRoot.node.id] });
      expect(
        (yield* s.getTree(threadId, { afterSeq: beforeDelete })).nodes.map((n) => n.id),
      ).toEqual([child.node.id]);
      expect(deleted.latestSeq).toBeGreaterThan(beforeDelete);

      // 6. getLatestSeq uses MAX(COALESCE(updated_seq, seq)) when sequences row is missing.
      yield* sql`DELETE FROM fork_tree_chat_sequences WHERE thread_id = ${threadId}`;
      const snapWithoutSeqRow = yield* s.getTree(threadId);
      expect(snapWithoutSeqRow.latestSeq).toBe(deleted.latestSeq);
    }).pipe(Effect.provide(makeRegressionLayer())),
);

it.effect(
  "fixes consolidateSubtree idempotency/visibility, expandConsolidated dangling edited_from_id, non-cascade summary delete, and hidden/voice user edits",
  () =>
    Effect.gen(function* () {
      const s = yield* TreeChatService.TreeChatService;
      const sql = yield* SqlClient.SqlClient;

      const parent = yield* s.postAssistantNode({ threadId, parentIds: [], text: "Parent" });
      const userRoot = yield* s.postUserNode({
        threadId,
        parentIds: [parent.node.id],
        text: "User branch root",
        clientRequestId: "cons-user-root",
      });
      const leaf = yield* s.postAssistantNode({
        threadId,
        parentIds: [userRoot.node.id],
        text: "Branch leaf",
      });

      // Consolidate with clientRequestId; collision with existing non-summary card fails.
      const collisionErr = yield* Effect.flip(
        s.consolidateSubtree({
          threadId,
          rootNodeId: userRoot.node.id,
          text: "Summary",
          clientRequestId: "cons-user-root",
        }),
      );
      expect(collisionErr.code).toBe("invalid_request");

      const cons = yield* s.consolidateSubtree({
        threadId,
        rootNodeId: userRoot.node.id,
        text: "Summary of branch",
        clientRequestId: "cons-req-1",
      });
      expect(cons.hiddenIds).toEqual([userRoot.node.id, leaf.node.id]);

      // Idempotent retry returns accurate hiddenIds.
      const consRetry = yield* s.consolidateSubtree({
        threadId,
        rootNodeId: userRoot.node.id,
        text: "Summary of branch",
        clientRequestId: "cons-req-1",
      });
      expect(consRetry.node.id).toBe(cons.node.id);
      expect(consRetry.hiddenIds).toEqual([userRoot.node.id, leaf.node.id]);

      // Editing a hidden consolidated user card is forbidden.
      const hiddenEditErr = yield* Effect.flip(
        s.editUserNode({
          threadId,
          nodeId: userRoot.node.id,
          text: "Should fail while hidden",
          clientRequestId: "edit-hidden",
        }),
      );
      expect(hiddenEditErr.code).toBe("invalid_request");

      // Expand clears edited_from_id to null when rootId === row.id (no dangling pointer to deleted summary).
      yield* sql`
        UPDATE fork_tree_chat_nodes SET edited_from_id = ${cons.node.id}
        WHERE thread_id = ${threadId} AND id = ${userRoot.node.id}
      `;
      yield* s.expandConsolidated({ threadId, nodeId: cons.node.id });
      const afterExpand = (yield* s.getTree(threadId)).nodes.find((n) => n.id === userRoot.node.id);
      expect(afterExpand?.editedFromId).toBeNull();

      // Re-consolidate, add follow-up under summary, then non-cascade delete summary:
      // follow-up must rewire to restored userRoot (not detach onto parent).
      const cons2 = yield* s.consolidateSubtree({
        threadId,
        rootNodeId: userRoot.node.id,
        text: "Summary 2",
      });
      const followUp = yield* s.postAssistantNode({
        threadId,
        parentIds: [cons2.node.id],
        text: "Follow-up reply",
      });
      yield* s.deleteNodes({ threadId, nodeIds: [cons2.node.id], cascade: false });
      const afterSummaryDelete = new Map(
        (yield* s.getTree(threadId)).nodes.map((n) => [n.id, n] as const),
      );
      expect(afterSummaryDelete.get(userRoot.node.id)?.consolidatedById).toBeUndefined();
      expect(afterSummaryDelete.get(followUp.node.id)?.parents).toEqual([userRoot.node.id]);

      // Allowing empty text on a voice user card while still rejecting empty text on text-only cards.
      yield* sql`
        UPDATE fork_tree_chat_nodes
        SET voice_attachment_json = '{"attachmentId":"att-1","fileName":"v.wav","mimeType":"audio/wav","sizeBytes":100}'
        WHERE thread_id = ${threadId} AND id = ${userRoot.node.id}
      `;
      const clearedVoiceText = yield* s.editUserNode({
        threadId,
        nodeId: userRoot.node.id,
        text: "",
        clientRequestId: "clear-voice-text",
      });
      expect(clearedVoiceText.node.text).toBe("");
    }).pipe(Effect.provide(makeRegressionLayer())),
);

it.effect("rejects consolidateSubtree on archived/deleted threads before writing to SQLite", () => {
  const archivedThreads = new Set<ThreadId>();
  return Effect.gen(function* () {
    const s = yield* TreeChatService.TreeChatService;
    const root = yield* s.postAssistantNode({ threadId, parentIds: [], text: "Root" });
    yield* s.postAssistantNode({ threadId, parentIds: [root.node.id], text: "Child" });

    archivedThreads.add(threadId);
    const err = yield* Effect.flip(
      s.consolidateSubtree({ threadId, rootNodeId: root.node.id, text: "Summary" }),
    );
    expect(err.code).toBe("invalid_request");
    expect((yield* s.getTree(threadId)).nodes).toHaveLength(2);
  }).pipe(Effect.provide(makeRegressionLayer({ archivedThreads })));
});

it.effect("skips reaction FYI forwarding for pruned workers", () => {
  let fyiRuns = 0;
  return Effect.gen(function* () {
    const s = yield* TreeChatService.TreeChatService;
    const card = yield* s.postAssistantNode({ threadId, parentIds: [], text: "Pruned card" });
    yield* s.setUserReaction({ threadId, nodeId: card.node.id, emoji: "👍", active: true });
    yield* Effect.yieldNow;
    expect(fyiRuns).toBe(0);
  }).pipe(
    Effect.provide(
      makeRegressionLayer({
        seedPrunedWorker: true,
        onFyiRun: () => {
          fyiRuns += 1;
        },
      }),
    ),
  );
});

it.effect(
  "does not hold the per-thread lock across slow dispatch and isolates subscriber queues across threads",
  () =>
    Effect.gen(function* () {
      const dispatchStarted = yield* Deferred.make<void>();
      const releaseDispatch = yield* Deferred.make<void>();
      let blockNextDispatch = true;

      yield* Effect.gen(function* () {
        const s = yield* TreeChatService.TreeChatService;

        // 1. Slow postUserNode on threadId does NOT block same-thread postAssistantNode or subscribe.
        const slowPost = yield* Effect.forkChild(
          s.postUserNode({
            threadId,
            parentIds: [],
            text: "Slow user card",
            clientRequestId: "slow-same-thread",
          }),
        );
        yield* Deferred.await(dispatchStarted);

        const sameThreadAssistant = yield* s.postAssistantNode({
          threadId,
          parentIds: [],
          text: "Unblocked same-thread assistant card",
        });
        expect(sameThreadAssistant.node.text).toBe("Unblocked same-thread assistant card");

        yield* Deferred.succeed(releaseDispatch, undefined);
        yield* Fiber.join(slowPost);

        // 2. Burst of 150 events on otherThreadId does not evict events for threadId's subscriber.
        const ready = yield* Deferred.make<void>();
        const subFiber = yield* s.subscribe(threadId).pipe(
          Stream.tap((e) =>
            e.type === "snapshot" ? Deferred.succeed(ready, undefined) : Effect.void,
          ),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Deferred.await(ready);

        const targetEventCard = yield* s.postAssistantNode({
          threadId,
          parentIds: [],
          text: "Must not be evicted by otherThreadId burst",
        });
        for (let i = 0; i < 150; i += 1) {
          yield* s.postAssistantNode({
            threadId: otherThreadId,
            parentIds: [],
            text: `Noise ${i}`,
          });
        }
        const events = Array.from(
          yield* Fiber.join(subFiber),
        ) as ReadonlyArray<TreeChatStreamEvent>;
        expect(events).toHaveLength(2);
        expect(events[1]).toMatchObject({
          type: "node.added",
          threadId,
          node: { id: targetEventCard.node.id },
        });
      }).pipe(
        Effect.provide(
          makeRegressionLayer({
            dispatchToThread: (input) => {
              if (!blockNextDispatch) {
                return Effect.succeed({
                  dispatch: { sequence: 1, storedEvents: [] },
                  mode: input.mode,
                });
              }
              blockNextDispatch = false;
              return Deferred.succeed(dispatchStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseDispatch)),
                Effect.as({
                  dispatch: { sequence: 1, storedEvents: [] },
                  mode: input.mode,
                }),
              );
            },
          }),
        ),
      );
    }),
);
