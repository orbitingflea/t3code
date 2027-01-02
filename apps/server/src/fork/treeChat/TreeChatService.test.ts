import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { isSilentTriggerMessageId } from "@t3tools/contracts/fork/threadSendOptions";
import {
  type CommandId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type TreeChatStreamEvent, TreeNodeId } from "@t3tools/contracts/fork/treeChat";
import type {
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { treeChatVoiceMessageId } from "@t3tools/shared/fork/voiceTranscription";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import { FyiForwardCommand } from "../threadSend/fyiForwardCommand.ts";
import type { FyiForwardPayload } from "../threadSend/fyiForwarder.ts";
import * as TreeChatService from "./TreeChatService.ts";
import { ensureTreeChatSchema } from "./TreeChatStore.ts";

const projectId = ProjectId.make("proj-tree-1");
const threadId = ThreadId.make("thread-tree-1");
const otherThreadId = ThreadId.make("thread-tree-2");

interface RecordedSend {
  readonly input: ThreadManagementService.ThreadManagementSendInput;
}

const makeTestSqliteLayer = () =>
  Layer.effectDiscard(Effect.flatMap(SqlClient.SqlClient, ensureTreeChatSchema)).pipe(
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  );

function makeTestLayer(options?: {
  readonly enabled?: boolean;
  readonly compactions?: ReadonlyArray<
    Extract<OrchestrationV2TurnItem, { readonly type: "compaction" }>
  >;
  readonly sends?: Array<RecordedSend>;
  readonly createdThreads?: Set<ThreadId>;
  readonly deletedThreads?: Set<ThreadId>;
  readonly archivedThreads?: Set<ThreadId>;
  readonly dispatchToThread?: ThreadManagementService.ThreadManagementService["Service"]["dispatchToThread"];
  readonly readReceipt?: CommandReceiptStore.CommandReceiptStoreV2["Service"]["getByCommandId"];
  readonly launch?: ThreadLaunchService.ThreadLaunchService["Service"]["launch"];
  readonly prepareRun?: ThreadLaunchService.ThreadLaunchService["Service"]["prepareRun"];
  readonly runsByThread?: ReadonlyMap<
    ThreadId,
    ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status" | "userMessageId">>
  >;
}) {
  const sends = options?.sends ?? [];
  const compactions = options?.compactions ?? [];
  const createdThreads = options?.createdThreads ?? new Set<ThreadId>();
  const deletedThreads = options?.deletedThreads ?? new Set<ThreadId>();
  const archivedThreads = options?.archivedThreads ?? new Set<ThreadId>();
  const runsByThread = options?.runsByThread;
  const now = DateTime.makeUnsafe("2026-12-09T00:00:00.000Z");

  const threadManagementLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (id) =>
      Effect.succeed(
        id === threadId ||
          id === otherThreadId ||
          createdThreads.has(id) ||
          deletedThreads.has(id) ||
          archivedThreads.has(id)
          ? ({
              id,
              projectId,
              deletedAt: deletedThreads.has(id) ? now : null,
              archivedAt: archivedThreads.has(id) ? now : null,
            } as unknown as Effect.Success<
              ReturnType<
                ThreadManagementService.ThreadManagementService["Service"]["getThreadShell"]
              >
            >)
          : null,
      ),
    getThreadRecords: (id, _fields, filter) => {
      const allRuns = runsByThread?.get(id) ?? [];
      const runs =
        filter?.runStatuses === undefined
          ? allRuns
          : allRuns.filter((run) => filter.runStatuses!.includes(run.status));
      return Effect.succeed({
        thread: { id, projectId },
        runs,
        turnItems: id === threadId ? compactions : [],
      } as unknown as Effect.Success<
        ReturnType<ThreadManagementService.ThreadManagementService["Service"]["getThreadRecords"]>
      >);
    },
    dispatchToThread: (input) => {
      if (options?.dispatchToThread !== undefined) {
        return options.dispatchToThread(input);
      }
      sends.push({ input });
      return Effect.succeed({
        dispatch: { sequence: 1, storedEvents: [] },
        mode: input.mode,
      });
    },
  });

  const threadLaunchLayer =
    options?.launch === undefined
      ? Layer.empty
      : Layer.succeed(
          ThreadLaunchService.ThreadLaunchService,
          ThreadLaunchService.ThreadLaunchService.of({
            launch: options.launch,
            admitChild: () => Effect.die("unused"),
            checkWorktreeBase: () => Effect.die("unused"),
            childWorktreeRepositories: () => Effect.die("unused"),
            isNonGitProject: () => Effect.die("unused"),
            resolveClientWorkspaceStrategy: () => Effect.die("unused"),
            retryPreparation: () => Effect.die("unused"),
            prepareRun: options.prepareRun ?? (() => Effect.die("unused")),
          }),
        );

  const sqliteLayer = makeTestSqliteLayer();
  const serviceLayer = TreeChatService.layerWithOptions({
    isEnabled: () => options?.enabled ?? true,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        threadManagementLayer,
        Layer.mock(CommandReceiptStore.CommandReceiptStoreV2)({
          getByCommandId: options?.readReceipt ?? (() => Effect.succeedNone),
          prepareCommit: () => {
            throw new Error("unused in test");
          },
        }),
        threadLaunchLayer,
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-tree-test-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        DocumentText.layer.pipe(Layer.provide(NodeServices.layer)),
        NodeCrypto.layer,
        NodeServices.layer,
      ),
    ),
  );
  return Layer.provideMerge(serviceLayer, sqliteLayer);
}

it.effect("rejects tree reads, outlines, and exports when Tree Chat is disabled", () =>
  Effect.gen(function* () {
    const service = yield* TreeChatService.TreeChatService;
    expect((yield* Effect.flip(service.getTree(threadId))).code).toBe("disabled");
    expect((yield* Effect.flip(service.getOutline({ threadId }))).code).toBe("disabled");
    expect((yield* Effect.flip(service.exportMarkdown({ threadId }))).code).toBe("disabled");
  }).pipe(Effect.provide(makeTestLayer({ enabled: false }))),
);

it.effect(
  "persists roots, siblings, edit-as-sibling, multi-parent merge, and dispatches silent user triggers",
  () => {
    const sends: Array<RecordedSend> = [];
    const compactionItem: Extract<OrchestrationV2TurnItem, { readonly type: "compaction" }> = {
      id: TurnItemId.make("item-compact-1"),
      threadId,
      runId: RunId.make("run-0"),
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: DateTime.makeUnsafe("2026-12-09T01:00:00.000Z"),
      completedAt: DateTime.makeUnsafe("2026-12-09T01:00:05.000Z"),
      updatedAt: DateTime.makeUnsafe("2026-12-09T01:00:05.000Z"),
      type: "compaction",
      driver: null,
      summary: "Compacted earlier turns",
    };

    return Effect.gen(function* () {
      const service = yield* TreeChatService.TreeChatService;

      const root = yield* service.postUserNode({
        threadId,
        parentIds: [],
        text: "Compare approach A and approach B",
        clientRequestId: "req-root",
      });
      expect(root.node.seq).toBe(1);
      expect(root.node.parents).toEqual([]);
      expect(root.node.role).toBe("user");
      expect(sends).toHaveLength(1);
      expect(isSilentTriggerMessageId(sends[0]!.input.messageId)).toBe(true);
      expect(sends[0]!.input.mode).toBe("auto");
      expect(sends[0]!.input.text).toContain(root.node.id);
      // Verify trigger prompt teaches reactions, consolidation, editing, deletion, and replies.
      expect(sends[0]!.input.text).toContain("tree_chat_react");
      expect(sends[0]!.input.text).toContain("tree_chat_edit");
      expect(sends[0]!.input.text).toContain("tree_chat_delete");
      expect(sends[0]!.input.text).toContain("tree_chat_reply");

      // A retry keeps the card and repeats the same send, in case the first one was lost.
      const retry = yield* service.postUserNode({
        threadId,
        parentIds: [],
        text: "Compare approach A and approach B",
        clientRequestId: "req-root",
      });
      expect(retry.node.id).toBe(root.node.id);
      expect(retry.node.seq).toBe(1);
      expect(sends[1]!.input.commandId).toBe(sends[0]!.input.commandId);
      expect(sends[1]!.input.messageId).toBe(sends[0]!.input.messageId);

      // Agent adds two sibling cards under root.
      const branchA = yield* service.postAssistantNode({
        threadId,
        parentIds: [root.node.id],
        text: "Approach A keeps writes local.",
        sourceRunId: RunId.make("run-1"),
      });
      const branchB = yield* service.postAssistantNode({
        threadId,
        parentIds: [root.node.id],
        text: "Approach B fans out work.",
        sourceRunId: RunId.make("run-1"),
      });
      expect(branchA.node.seq).toBe(2);
      expect(branchB.node.seq).toBe(3);

      // User sends two rapid sibling replies under branchA (one with quote), plus an edit-as-sibling.
      const followUp1 = yield* service.postUserNode({
        threadId,
        parentIds: [branchA.node.id],
        text: "What happens under disk pressure?",
        quote: "keeps writes local",
        clientRequestId: "req-follow-1",
      });
      const followUp2 = yield* service.postUserNode({
        threadId,
        parentIds: [branchA.node.id],
        text: "How fast is cold startup?",
        clientRequestId: "req-follow-2",
      });
      expect(followUp2.node.parents).toEqual([branchA.node.id]);
      const editedSibling = yield* service.postUserNode({
        threadId,
        parentIds: [branchA.node.id],
        text: "What happens under disk pressure on NVMe?",
        editedFromId: followUp1.node.id,
        clientRequestId: "req-edit-1",
      });
      expect(editedSibling.node.editedFromId).toBe(followUp1.node.id);
      expect(editedSibling.node.parents).toEqual([branchA.node.id]);
      expect(sends.every((entry) => entry.input.mode === "auto")).toBe(true);

      // Multi-parent merge card supported by parents_json.
      const merged = yield* service.postAssistantNode({
        threadId,
        parentIds: [branchA.node.id, branchB.node.id],
        text: "Hybrid combines local durability with fan-out.",
      });
      expect(merged.node.parents).toEqual([branchA.node.id, branchB.node.id]);

      const snapshot = yield* service.getTree(threadId);
      expect(snapshot.latestSeq).toBe(7);
      expect(snapshot.nodes.map((node) => node.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect(snapshot.compactions).toEqual([
        {
          id: "item-compact-1",
          createdAt: "2026-12-09T01:00:05.000Z",
          summary: "Compacted earlier turns",
        },
      ]);
    }).pipe(Effect.provide(makeTestLayer({ enabled: true, compactions: [compactionItem], sends })));
  },
);

it.effect("streams live node additions to subscribers without polling and isolates threads", () =>
  Effect.gen(function* () {
    const service = yield* TreeChatService.TreeChatService;
    const receivedFiber = yield* service
      .subscribe(threadId)
      .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);

    // Yield so subscription registers before publishing.
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;

    yield* service.postAssistantNode({
      threadId: otherThreadId,
      parentIds: [],
      text: "Card on another thread",
    });
    const added = yield* service.postAssistantNode({
      threadId,
      parentIds: [],
      text: "Live assistant card on target thread",
    });

    const events = Array.from(
      yield* Fiber.join(receivedFiber),
    ) as ReadonlyArray<TreeChatStreamEvent>;
    expect(events).toHaveLength(2);
    expect(events[0]?.type).toBe("snapshot");
    expect(events[1]).toEqual({
      type: "node.added",
      threadId,
      node: added.node,
      latestSeq: added.latestSeq,
    });
  }).pipe(Effect.provide(makeTestLayer({ enabled: true }))),
);

it.effect(
  "supports in-place user edit, assistant edit/reparenting, reactions, and ordered node.updated streams",
  () => {
    const sends: Array<RecordedSend> = [];
    return Effect.gen(function* () {
      const service = yield* TreeChatService.TreeChatService;

      const root = yield* service.postUserNode({
        threadId,
        parentIds: [],
        text: "Original question",
        clientRequestId: "req-u1",
      });
      const followUp = yield* service.postUserNode({
        threadId,
        parentIds: [],
        text: "Overlapping follow-up question",
        clientRequestId: "req-u2",
      });
      const reply = yield* service.postAssistantNode({
        threadId,
        parentIds: [root.node.id],
        text: "Initial answer",
      });

      const sendsBefore = sends.length;

      // Subscribe AFTER nodes exist so node.updated arrives for cards with seq <= initialSeq.
      const receivedFiber = yield* service
        .subscribe(threadId)
        .pipe(Stream.take(5), Stream.runCollect, Effect.forkChild);

      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      // 1. User edits root in place -> preserves id/seq/parents, emits node.updated, notifies agent.
      const edited = yield* service.editUserNode({
        threadId,
        nodeId: root.node.id,
        text: "Refined question with constraints",
        clientRequestId: "req-edit-u1",
      });
      expect(edited.node.id).toBe(root.node.id);
      expect(edited.node.seq).toBe(root.node.seq);
      expect(edited.node.text).toBe("Refined question with constraints");
      expect(sends).toHaveLength(sendsBefore + 1);
      const editTrigger = sends[sends.length - 1]!.input;
      expect(isSilentTriggerMessageId(editTrigger.messageId)).toBe(true);
      expect(editTrigger.mode).toBe("auto");
      expect(editTrigger.text).toContain("Original question");
      expect(editTrigger.text).toContain("Refined question with constraints");

      // Identical text edit is a no-op (no agent trigger, no stream event).
      yield* service.editUserNode({
        threadId,
        nodeId: root.node.id,
        text: "Refined question with constraints",
        clientRequestId: "req-edit-u1-noop",
      });
      expect(sends).toHaveLength(sendsBefore + 1);

      // 2. User reaction -> idempotent, emits node.updated once, never triggers agent.
      const reactedUser = yield* service.setUserReaction({
        threadId,
        nodeId: reply.node.id,
        emoji: "👍",
        active: true,
      });
      expect(reactedUser.node.reactions.map((r) => `${r.actor}:${r.emoji}`)).toEqual(["user:👍"]);
      expect(sends).toHaveLength(sendsBefore + 1);

      // Repeat active:true is idempotent (no extra event).
      yield* service.setUserReaction({
        threadId,
        nodeId: reply.node.id,
        emoji: "👍",
        active: true,
      });

      // 3. Assistant reaction on the same card -> both actors preserved in canonical tie-break order.
      const reactedAssistant = yield* service.setReaction({
        threadId,
        nodeId: reply.node.id,
        actor: "assistant",
        emoji: "👍",
        active: true,
      });
      expect(reactedAssistant.node.reactions.map((r) => `${r.actor}:${r.emoji}`)).toEqual([
        "assistant:👍",
        "user:👍",
      ]);

      // 4. Agent edits reply in place and links followUp as an additional parent.
      const consolidated = yield* service.editNode({
        threadId,
        nodeId: reply.node.id,
        text: "Consolidated answer for both questions",
        addParentIds: [followUp.node.id],
      });
      expect(consolidated.node.id).toBe(reply.node.id);
      expect(consolidated.node.parents).toEqual([root.node.id, followUp.node.id]);
      expect(consolidated.node.text).toBe("Consolidated answer for both questions");
      expect(consolidated.node.reactions).toHaveLength(2);

      // Reject wrong role on user WS edit.
      const wrongRoleUserEdit = yield* Effect.flip(
        service.editUserNode({
          threadId,
          nodeId: reply.node.id,
          text: "Cannot edit assistant card",
          clientRequestId: "req-wrong-role",
        }),
      );
      expect(wrongRoleUserEdit.code).toBe("invalid_request");

      // Agent editNode can edit user cards (text, quote set/clear, parent replacement/removal) without triggering a user send.
      const sendsBeforeAgentUserEdit = sends.length;
      const editedUserByAgent = yield* service.editNode({
        threadId,
        nodeId: followUp.node.id,
        text: "Updated user card by agent",
        quote: "Highlighted constraint",
        parentIds: [root.node.id],
      });
      expect(editedUserByAgent.node.role).toBe("user");
      expect(editedUserByAgent.node.text).toBe("Updated user card by agent");
      expect(editedUserByAgent.node.quote).toBe("Highlighted constraint");
      expect(editedUserByAgent.node.parents).toEqual([root.node.id]);
      expect(sends).toHaveLength(sendsBeforeAgentUserEdit);

      const clearedUserQuoteAndParents = yield* service.editNode({
        threadId,
        nodeId: followUp.node.id,
        quote: "",
        parentIds: [],
      });
      expect(clearedUserQuoteAndParents.node.quote).toBeNull();
      expect(clearedUserQuoteAndParents.node.parents).toEqual([]);

      const events = Array.from(
        yield* Fiber.join(receivedFiber),
      ) as ReadonlyArray<TreeChatStreamEvent>;
      expect(events.map((e) => e.type)).toEqual([
        "snapshot",
        "node.updated",
        "node.updated",
        "node.updated",
        "node.updated",
      ]);
      if (events[4]?.type === "node.updated") {
        expect(events[4].node.parents).toEqual([root.node.id, followUp.node.id]);
        expect(events[4].node.text).toBe("Consolidated answer for both questions");
        expect(events[4].node.reactions).toHaveLength(2);
      }
    }).pipe(Effect.provide(makeTestLayer({ enabled: true, sends })));
  },
);

it.effect("fails with not_found when referencing a missing parent card", () =>
  Effect.gen(function* () {
    const service = yield* TreeChatService.TreeChatService;
    const error = yield* Effect.flip(
      service.postAssistantNode({
        threadId,
        parentIds: [TreeNodeId.make("tc-missing")],
        text: "Orphan child",
      }),
    );
    expect(error.code).toBe("not_found");
  }).pipe(Effect.provide(makeTestLayer({ enabled: true }))),
);

it.effect(
  "deletes cards with default splicing, optional cascade, reaction/editedFromId cleanup, monotonic latestSeq, and atomic nodes.deleted stream events",
  () =>
    Effect.gen(function* () {
      const service = yield* TreeChatService.TreeChatService;

      const root1 = yield* service.postUserNode({
        threadId,
        parentIds: [],
        text: "Root 1",
        clientRequestId: "del-r1",
      });
      const root2 = yield* service.postUserNode({
        threadId,
        parentIds: [],
        text: "Root 2",
        clientRequestId: "del-r2",
      });
      const mid = yield* service.postAssistantNode({
        threadId,
        parentIds: [root1.node.id],
        text: "Middle assistant card",
      });
      const editedSibling = yield* service.postUserNode({
        threadId,
        parentIds: [root1.node.id],
        text: "Sibling edited from mid",
        editedFromId: mid.node.id,
        clientRequestId: "del-sib",
      });
      const child = yield* service.postAssistantNode({
        threadId,
        parentIds: [mid.node.id],
        text: "Child under mid",
      });
      const exclusiveLeaf = yield* service.postAssistantNode({
        threadId,
        parentIds: [child.node.id],
        text: "Exclusive leaf under child",
      });
      const sharedMerge = yield* service.postAssistantNode({
        threadId,
        parentIds: [child.node.id, root2.node.id],
        text: "Shared merge with root2",
      });

      yield* service.setReaction({
        threadId,
        nodeId: mid.node.id,
        actor: "assistant",
        emoji: "👍",
        active: true,
      });
      yield* service.setReaction({
        threadId,
        nodeId: child.node.id,
        actor: "user",
        emoji: "✅",
        active: true,
      });

      const receivedFiber = yield* service
        .subscribe(threadId)
        .pipe(Stream.take(4), Stream.runCollect, Effect.forkChild);

      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      // 1. Default delete of `mid`: splices `child` -> `root1`, clears `editedSibling.editedFromId`, removes `mid` reaction, advances latestSeq 7 -> 8.
      const spliced = yield* service.deleteNodes({
        threadId,
        nodeIds: [mid.node.id],
      });
      expect(spliced.deletedIds).toEqual([mid.node.id]);
      expect(spliced.latestSeq).toBe(8);
      expect(spliced.updatedNodes.map((n) => n.id)).toEqual([editedSibling.node.id, child.node.id]);
      expect(spliced.updatedNodes[0]?.editedFromId).toBeNull();
      expect(spliced.updatedNodes[1]?.parents).toEqual([root1.node.id]);
      expect(spliced.updatedNodes[1]?.reactions).toHaveLength(1);

      // 2. Cascade delete of `child`: deletes `child` and `exclusiveLeaf`, preserves `sharedMerge` with `[root2]`, advances latestSeq 8 -> 9.
      const cascaded = yield* service.deleteNodes({
        threadId,
        nodeIds: [child.node.id],
        cascade: true,
      });
      expect(cascaded.deletedIds).toEqual([child.node.id, exclusiveLeaf.node.id]);
      expect(cascaded.latestSeq).toBe(9);
      expect(cascaded.updatedNodes).toHaveLength(1);
      expect(cascaded.updatedNodes[0]?.id).toBe(sharedMerge.node.id);
      expect(cascaded.updatedNodes[0]?.parents).toEqual([root2.node.id]);

      // Missing ID in batch fails atomically without deleting anything.
      const missingErr = yield* Effect.flip(
        service.deleteNodes({
          threadId,
          nodeIds: [root1.node.id, TreeNodeId.make("tc-does-not-exist")],
        }),
      );
      expect(missingErr.code).toBe("not_found");

      // 3. Delete all remaining cards -> tree is empty, latestSeq advances 9 -> 10, next insert gets seq 11.
      const remaining = yield* service.getTree(threadId);
      expect(remaining.latestSeq).toBe(9);
      const cleared = yield* service.deleteNodes({
        threadId,
        nodeIds: remaining.nodes.map((n) => n.id),
      });
      expect(cleared.latestSeq).toBe(10);

      const emptySnap = yield* service.getTree(threadId);
      expect(emptySnap.nodes).toEqual([]);
      expect(emptySnap.latestSeq).toBe(10);

      const fresh = yield* service.postAssistantNode({
        threadId,
        parentIds: [],
        text: "Fresh card after full delete",
      });
      expect(fresh.node.seq).toBe(11);
      expect(fresh.latestSeq).toBe(11);

      const events = Array.from(
        yield* Fiber.join(receivedFiber),
      ) as ReadonlyArray<TreeChatStreamEvent>;
      expect(events.map((e) => e.type)).toEqual([
        "snapshot",
        "nodes.deleted",
        "nodes.deleted",
        "nodes.deleted",
      ]);
      if (events[1]?.type === "nodes.deleted") {
        expect(events[1].deletedIds).toEqual([mid.node.id]);
        expect(events[1].updatedNodes.map((n) => n.id)).toEqual([
          editedSibling.node.id,
          child.node.id,
        ]);
        expect(events[1].latestSeq).toBe(8);
      }
      if (events[2]?.type === "nodes.deleted") {
        expect(events[2].deletedIds).toEqual([child.node.id, exclusiveLeaf.node.id]);
        expect(events[2].updatedNodes.map((n) => n.id)).toEqual([sharedMerge.node.id]);
        expect(events[2].latestSeq).toBe(9);
      }
      if (events[3]?.type === "nodes.deleted") {
        expect(events[3].latestSeq).toBe(10);
      }
    }).pipe(Effect.provide(makeTestLayer({ enabled: true }))),
);

it.effect(
  "preserves monotonic latestSeq when deleting cards on a pre-existing thread without a sequences row",
  () =>
    Effect.gen(function* () {
      const service = yield* TreeChatService.TreeChatService;
      const sql = yield* SqlClient.SqlClient;
      const card = yield* service.postAssistantNode({
        threadId,
        parentIds: [],
        text: "Legacy card",
      });
      yield* sql`DELETE FROM fork_tree_chat_sequences WHERE thread_id = ${threadId}`;
      yield* sql`
        UPDATE fork_tree_chat_nodes
        SET seq = 5
        WHERE thread_id = ${threadId} AND id = ${card.node.id}
      `;

      const deleted = yield* service.deleteNodes({
        threadId,
        nodeIds: [card.node.id],
      });
      expect(deleted.latestSeq).toBe(6);

      const nextCard = yield* service.postAssistantNode({
        threadId,
        parentIds: [],
        text: "New card after deleting legacy row",
      });
      expect(nextCard.node.seq).toBe(7);
      expect(nextCard.latestSeq).toBe(7);
    }).pipe(Effect.provide(makeTestLayer({ enabled: true }))),
);

it.effect(
  "persists manual doneOverride with idempotent node.updated events and upgrades legacy tables",
  () => {
    const sends: Array<RecordedSend> = [];
    return Effect.gen(function* () {
      const service = yield* TreeChatService.TreeChatService;
      const card = yield* service.postAssistantNode({
        threadId,
        parentIds: [],
        text: "Design proposal",
      });
      expect(card.node.doneOverride).toBeNull();

      const receivedFiber = yield* service
        .subscribe(threadId)
        .pipe(Stream.take(4), Stream.runCollect, Effect.forkChild);

      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const lockedDone = yield* service.setDoneOverride({
        threadId,
        nodeId: card.node.id,
        doneOverride: "done",
      });
      expect(lockedDone.node.doneOverride).toBe("done");
      expect(lockedDone.latestSeq).toBe(card.latestSeq);

      // Idempotent repeat does not emit a duplicate stream event.
      yield* service.setDoneOverride({
        threadId,
        nodeId: card.node.id,
        doneOverride: "done",
      });

      const lockedUndone = yield* service.setDoneOverride({
        threadId,
        nodeId: card.node.id,
        doneOverride: "undone",
      });
      expect(lockedUndone.node.doneOverride).toBe("undone");

      const cleared = yield* service.setDoneOverride({
        threadId,
        nodeId: card.node.id,
        doneOverride: null,
      });
      expect(cleared.node.doneOverride).toBeNull();
      expect(sends).toHaveLength(0);

      const snapshot = yield* service.getTree(threadId);
      expect(snapshot.nodes[0]?.doneOverride).toBeNull();

      const events = Array.from(
        yield* Fiber.join(receivedFiber),
      ) as ReadonlyArray<TreeChatStreamEvent>;
      expect(events.map((event) => event.type)).toEqual([
        "snapshot",
        "node.updated",
        "node.updated",
        "node.updated",
      ]);
      if (events[1]?.type === "node.updated") expect(events[1].node.doneOverride).toBe("done");
      if (events[2]?.type === "node.updated") expect(events[2].node.doneOverride).toBe("undone");
      if (events[3]?.type === "node.updated") expect(events[3].node.doneOverride).toBeNull();

      // Verify legacy fork_tree_chat_nodes table without done_override upgrades cleanly.
      yield* Effect.gen(function* () {
        const legacySql = yield* SqlClient.SqlClient;
        yield* legacySql`
          CREATE TABLE fork_tree_chat_nodes (
            id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            role TEXT NOT NULL,
            text TEXT NOT NULL,
            quote TEXT,
            source_run_id TEXT,
            edited_from_id TEXT,
            client_request_id TEXT,
            created_at TEXT NOT NULL,
            seq INTEGER NOT NULL
          )
        `;
        yield* legacySql`
          INSERT INTO fork_tree_chat_nodes (id, thread_id, role, text, created_at, seq)
          VALUES ('tc-legacy', ${threadId}, 'assistant', 'Legacy card', '2026-12-14T00:00:00.000Z', 1)
        `;
        yield* ensureTreeChatSchema(legacySql);
        const rows = yield* legacySql<{ readonly done_override: string | null }>`
          SELECT done_override FROM fork_tree_chat_nodes WHERE id = 'tc-legacy'
        `;
        expect(rows[0]?.done_override).toBeNull();
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));
    }).pipe(Effect.provide(makeTestLayer({ enabled: true, sends })));
  },
);

it.effect(
  "forwards changed user reactions through existing FYI forwarder without waking the agent",
  () => {
    const sends: Array<RecordedSend> = [];
    const forwardedPayloads: Array<FyiForwardPayload> = [];
    let exitCode = 0;

    const codexInstanceId = ProviderInstanceId.make("codex");
    const sqliteLayer = makeTestSqliteLayer();
    const threadManagementLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (id) =>
        Effect.succeed({
          id,
          projectId,
          providerInstanceId: codexInstanceId,
          deletedAt: null,
          archivedAt: null,
          handoff: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
          creationSource: "web",
        } as unknown as Effect.Success<
          ReturnType<ThreadManagementService.ThreadManagementService["Service"]["getThreadShell"]>
        >),
      getThreadRecords: () =>
        Effect.succeed({
          thread: { id: threadId, projectId },
          turnItems: [],
        } as unknown as Effect.Success<
          ReturnType<ThreadManagementService.ThreadManagementService["Service"]["getThreadRecords"]>
        >),
      dispatchToThread: (input) => {
        sends.push({ input });
        return Effect.die("reactions must never wake the agent via dispatchToThread");
      },
    });

    const fyiRuntimeLayer = Layer.mergeAll(
      threadManagementLayer,
      Layer.mock(CommandReceiptStore.CommandReceiptStoreV2)({
        prepareCommit: () => {
          throw new Error("unused in test");
        },
      }),
      NodeCrypto.layer,
      Layer.succeed(ServerConfig.ServerConfig, { baseDir: "/tmp/t3-tree-fyi-test" } as never),
      DocumentText.layer.pipe(Layer.provide(NodeServices.layer)),
      Layer.succeed(ProcessRunner.ProcessRunner, {
        run: (input) => {
          forwardedPayloads.push(JSON.parse(input.stdin ?? "{}") as FyiForwardPayload);
          return Effect.succeed({
            stdout: "",
            stderr: "",
            code: exitCode as ProcessRunner.ProcessRunOutput["code"],
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          });
        },
      }),
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([
          { instanceId: codexInstanceId, driver: ProviderDriverKind.make("codex") } as never,
        ]),
      }),
      Layer.succeed(HostProcess.Environment, { PATH: "/usr/bin" }),
      Layer.succeed(FyiForwardCommand, "/usr/bin/fyi-forward"),
      NodeServices.layer,
    );

    const layer = Layer.provideMerge(
      TreeChatService.layerWithOptions({ isEnabled: () => true }).pipe(
        Layer.provide(fyiRuntimeLayer),
      ),
      sqliteLayer,
    );

    return Effect.gen(function* () {
      const service = yield* TreeChatService.TreeChatService;
      const card = yield* service.postAssistantNode({
        threadId,
        parentIds: [],
        text: "Should we adopt continuous zoom?",
      });

      // Adding a user reaction forwards one FYI note without waking the agent.
      yield* service.setUserReaction({
        threadId,
        nodeId: card.node.id,
        emoji: "👍",
        active: true,
      });
      expect(forwardedPayloads).toHaveLength(1);
      expect(forwardedPayloads[0]?.version).toBe(1);
      expect(forwardedPayloads[0]?.threadId).toBe(threadId);
      expect(forwardedPayloads[0]?.baseDir).toBe("/tmp/t3-tree-fyi-test");
      expect(forwardedPayloads[0]?.driverKind).toBe(ProviderDriverKind.make("codex"));
      expect(isSilentTriggerMessageId(forwardedPayloads[0]!.messageId)).toBe(true);
      expect(forwardedPayloads[0]?.message).toContain("reacted 👍 on");
      expect(forwardedPayloads[0]?.message).toContain(card.node.id);
      expect(forwardedPayloads[0]?.message).toContain("Should we adopt continuous zoom?");
      expect(sends).toHaveLength(0);

      // Idempotent repeat does not forward a duplicate FYI.
      yield* service.setUserReaction({
        threadId,
        nodeId: card.node.id,
        emoji: "👍",
        active: true,
      });
      expect(forwardedPayloads).toHaveLength(1);

      // Assistant reactions never forward FYI.
      yield* service.setReaction({
        threadId,
        nodeId: card.node.id,
        actor: "assistant",
        emoji: "👀",
        active: true,
      });
      expect(forwardedPayloads).toHaveLength(1);

      // Removing a user reaction forwards removal FYI; forwarder failure never wakes or fails RPC.
      exitCode = 1;
      const removed = yield* service.setUserReaction({
        threadId,
        nodeId: card.node.id,
        emoji: "👍",
        active: false,
      });
      expect(removed.node.reactions.map((r) => `${r.actor}:${r.emoji}`)).toEqual(["assistant:👀"]);
      expect(forwardedPayloads).toHaveLength(2);
      expect(forwardedPayloads[1]?.message).toContain("removed 👍 from");
      expect(sends).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "dispatches single-agent actions without clutter cards, bumps updatedSeq on agent edits, supports user delete/batch done, and preserves DAG merges + follow-ups across consolidate/expand",
  () => {
    const sends: Array<RecordedSend> = [];
    return Effect.gen(function* () {
      const s = yield* TreeChatService.TreeChatService;
      const post = (parents: ReadonlyArray<TreeNodeId>, text: string) =>
        s.postAssistantNode({ threadId, parentIds: parents, text });
      const root = yield* post([], "Original architecture proposal");
      const userChild = yield* s.postUserNode({
        threadId,
        parentIds: [root.node.id],
        text: "User follow-up detail",
        clientRequestId: "act-user-1",
      });
      const leftChild = yield* post([userChild.node.id], "Left detail");
      const right = yield* post([root.node.id], "Right branch");
      const sharedMerge = yield* post([leftChild.node.id, right.node.id], "Shared merge card");
      sends.length = 0;

      // In-place agent edit bumps updatedSeq + latestSeq while keeping seq & doneOverride stable.
      yield* s.setDoneOverride({ threadId, nodeId: root.node.id, doneOverride: "done" });
      const edited = yield* s.editNode({ threadId, nodeId: root.node.id, text: "Concise TLDR" });
      expect([edited.node.seq, edited.node.updatedSeq, edited.node.doneOverride]).toEqual([
        root.node.seq,
        edited.latestSeq,
        "done",
      ]);

      // All 5 menu actions send silent triggers on current thread, zero user cards added.
      const beforeCount = (yield* s.getTree(threadId)).nodes.length;
      const actions = [
        ["card.tldr", root.node.id, "TLDR"],
        ["card.refresh", root.node.id, "Refresh"],
        ["card.consolidate_subtree", root.node.id, "Consolidate Subtree"],
        ["tree.check_gaps", undefined, "Check Gaps & Conflicts"],
        ["tree.organize", undefined, "Organize Tree"],
      ] as const;
      for (const [action, nodeId] of actions) {
        yield* s.dispatchAction({
          threadId,
          action,
          ...(nodeId ? { nodeId } : {}),
          clientRequestId: `req-${action}`,
        });
      }
      expect((yield* s.getTree(threadId)).nodes).toHaveLength(beforeCount);
      expect(sends).toHaveLength(5);
      actions.forEach(([, , needle], idx) => {
        expect(sends[idx]?.input.threadId).toBe(threadId);
        expect(sends[idx]?.input.mode).toBe("auto");
        expect(isSilentTriggerMessageId(sends[idx]!.input.messageId)).toBe(true);
        expect(sends[idx]?.input.text).toContain(needle);
      });
      expect(
        (yield* Effect.flip(
          s.dispatchAction({
            threadId,
            action: "card.consolidate_subtree",
            nodeId: sharedMerge.node.id,
            clientRequestId: "req-leaf",
          }),
        )).code,
      ).toBe("invalid_request");

      // Consolidate left exclusive subtree (keeps sharedMerge visible), reply under summary, export, expand.
      const cons = yield* s.consolidateSubtree({
        threadId,
        rootNodeId: userChild.node.id,
        text: "Consolidated left summary",
      });
      expect(cons.hiddenIds).toEqual([userChild.node.id, leftChild.node.id]);
      const followUp = yield* post([cons.node.id], "Follow-up on consolidated left");
      const exported = yield* s.exportMarkdown({ threadId });
      expect(exported.visibleMarkdown).toContain("Consolidated left summary");
      expect(exported.visibleMarkdown).toContain("Follow-up on consolidated left");
      expect(exported.appendixMarkdown).toContain("Left detail");
      expect(exported.appendixMarkdown).toContain("Follow-up on consolidated left");
      expect(exported.appendixMarkdown).not.toContain("Consolidated left summary");

      yield* s.expandConsolidated({ threadId, nodeId: cons.node.id });
      const byId = new Map((yield* s.getTree(threadId)).nodes.map((n) => [n.id, n] as const));
      expect(byId.has(cons.node.id)).toBe(false);
      expect(byId.get(sharedMerge.node.id)?.parents).toEqual([leftChild.node.id, right.node.id]);
      expect(byId.get(followUp.node.id)?.parents).toEqual([userChild.node.id]);

      // User-only delete with splice (assistant delete rejected).
      expect((yield* Effect.flip(s.deleteUserNode({ threadId, nodeId: root.node.id }))).code).toBe(
        "invalid_request",
      );
      const del = yield* s.deleteUserNode({ threadId, nodeId: userChild.node.id });
      expect(del.deletedIds).toEqual([userChild.node.id]);
      expect(del.updatedNodes.find((n) => n.id === leftChild.node.id)?.parents).toEqual([
        root.node.id,
      ]);
    }).pipe(Effect.provide(makeTestLayer({ enabled: true, sends })));
  },
);

it.effect(
  "creates a missing thread atomically on root postUserNode and rolls back only launches that were not accepted",
  () => {
    const draftThreadId = ThreadId.make("thread-tree-draft-new");
    const postCommitThreadId = ThreadId.make("thread-tree-draft-post-commit");
    const createdThreads = new Set<ThreadId>();
    const acceptedCommands = new Set<CommandId>();
    const sends: Array<RecordedSend> = [];
    const launched: Array<ThreadLaunchService.ThreadLaunchInput> = [];
    const preparedRuns: Array<ThreadLaunchService.ThreadLaunchPreparationInput> = [];
    const runsByThread = new Map<
      ThreadId,
      Array<Pick<OrchestrationV2Run, "id" | "status" | "userMessageId">>
    >();
    let failMode: "none" | "pre-commit" | "lost-race" | "post-commit" | "receipts-unreadable" =
      "none";
    const createThread = {
      projectId,
      title: "New thread",
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.3-codex",
      },
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      branch: null,
      worktreePath: null,
    };

    return Effect.gen(function* () {
      const s = yield* TreeChatService.TreeChatService;

      expect(
        (yield* Effect.flip(
          s.postUserNode({
            threadId: draftThreadId,
            parentIds: [TreeNodeId.make("tc-missing-parent")],
            text: "Cannot create with parents",
            createThread,
            clientRequestId: "req-draft-parents",
          }),
        )).code,
      ).toBe("invalid_request");

      failMode = "pre-commit";
      expect(
        (yield* Effect.flip(
          s.postUserNode({
            threadId: draftThreadId,
            parentIds: [],
            text: "First card fails launch",
            createThread,
            clientRequestId: "req-draft-fail",
          }),
        )).code,
      ).toBe("internal");
      expect((yield* s.getTree(draftThreadId)).nodes).toEqual([]);

      // The main composer created the thread first, so the thread exists but this card's message
      // is not in it.
      failMode = "lost-race";
      const raceThreadId = ThreadId.make("thread-tree-draft-race");
      const raceInput = {
        threadId: raceThreadId,
        parentIds: [],
        text: "Loses the race to create the thread",
        createThread,
        clientRequestId: "req-draft-race",
      };
      expect((yield* Effect.flip(s.postUserNode(raceInput))).code).toBe("internal");
      expect((yield* s.getTree(raceThreadId)).nodes).toEqual([]);
      yield* s.postUserNode(raceInput);
      expect(launched).toHaveLength(2);
      expect(sends.map(({ input }) => input.threadId)).toEqual([raceThreadId]);

      failMode = "post-commit";
      const received = yield* s
        .subscribe(postCommitThreadId)
        .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      expect(
        (yield* Effect.flip(
          s.postUserNode({
            threadId: postCommitThreadId,
            parentIds: [],
            text: "Committed before launch verify error",
            createThread,
            clientRequestId: "req-draft-post-commit",
          }),
        )).code,
      ).toBe("internal");
      const preserved = (yield* s.getTree(postCommitThreadId)).nodes;
      expect(preserved).toHaveLength(1);
      expect(Array.from(yield* Fiber.join(received))[1]).toMatchObject({
        type: "node.added",
        node: { id: preserved[0]?.id },
      });
      failMode = "none";
      const retried = yield* s.postUserNode({
        threadId: postCommitThreadId,
        parentIds: [],
        text: "Committed before launch verify error",
        createThread,
        clientRequestId: "req-draft-post-commit",
      });
      expect(retried.node.id).toBe(preserved[0]?.id);
      expect(launched).toHaveLength(4);
      expect(launched[3]?.commandId).toBe(launched[2]?.commandId);

      const created = yield* s.postUserNode({
        threadId: draftThreadId,
        parentIds: [],
        text: "First card succeeds",
        createThread,
        clientRequestId: "req-draft-ok",
      });
      expect(launched).toHaveLength(5);
      expect(launched[4]?.threadId).toBe(draftThreadId);
      expect(launched[4]?.projectId).toBe(projectId);
      expect(launched[4]?.initialMessage?.text).toContain("First card succeeds");
      expect((yield* s.getTree(draftThreadId)).nodes.map((node) => node.id)).toEqual([
        created.node.id,
      ]);

      const sendsBeforeRetry = sends.length;
      const retriedWithoutCreateThread = yield* s.postUserNode({
        threadId: draftThreadId,
        parentIds: [],
        text: "First card succeeds",
        clientRequestId: "req-draft-ok",
      });
      expect(retriedWithoutCreateThread.node.id).toBe(created.node.id);
      expect(launched).toHaveLength(5);
      expect(sends).toHaveLength(sendsBeforeRetry);
      expect(preparedRuns).toEqual([]);

      const preparingRunId = RunId.make("run-draft-preparing");
      runsByThread.set(draftThreadId, [
        {
          id: preparingRunId,
          status: "preparing",
          userMessageId: treeChatVoiceMessageId(created.node.id),
        },
      ]);
      const retriedPreparingWithoutCreateThread = yield* s.postUserNode({
        threadId: draftThreadId,
        parentIds: [],
        text: "First card succeeds",
        clientRequestId: "req-draft-ok",
      });
      expect(retriedPreparingWithoutCreateThread.node.id).toBe(created.node.id);
      expect(preparedRuns).toEqual([
        {
          commandId: launched[4]!.commandId,
          threadId: draftThreadId,
          runId: preparingRunId,
        },
      ]);
      expect(launched).toHaveLength(5);
      expect(sends).toHaveLength(sendsBeforeRetry);

      failMode = "receipts-unreadable";
      const unreadableInput = {
        threadId: ThreadId.make("thread-tree-draft-unreadable"),
        parentIds: [],
        text: "Sent, but the receipt cannot be read",
        createThread,
        clientRequestId: "req-draft-unreadable",
      };
      yield* Effect.flip(s.postUserNode(unreadableInput));
      const kept = (yield* s.getTree(unreadableInput.threadId)).nodes;
      expect(kept).toHaveLength(1);
      failMode = "none";
      expect((yield* s.postUserNode(unreadableInput)).node.id).toBe(kept[0]?.id);
    }).pipe(
      Effect.provide(
        makeTestLayer({
          enabled: true,
          sends,
          createdThreads,
          runsByThread,
          prepareRun: (input) =>
            Effect.sync(() => {
              preparedRuns.push(input);
            }),
          readReceipt: (commandId) =>
            failMode === "receipts-unreadable"
              ? Effect.fail(new CommandReceiptStore.CommandReceiptStoreReadError({ commandId }))
              : Effect.succeed(
                  acceptedCommands.has(commandId)
                    ? Option.some({
                        commandId,
                        threadId,
                        commandType: "thread.launch",
                        acceptedAt: DateTime.makeUnsafe("2026-12-09T00:00:00.000Z"),
                        resultSequence: 1,
                        status: "accepted",
                        error: null,
                      })
                    : Option.none(),
                ),
          launch: (input) => {
            launched.push(input);
            if (failMode === "lost-race") createdThreads.add(input.threadId!);
            if (failMode === "pre-commit" || failMode === "lost-race") {
              return Effect.fail(
                new ThreadLaunchService.ThreadLaunchError({
                  operation: "create-thread",
                  commandId: input.commandId,
                  projectId: input.projectId,
                  threadId: input.threadId,
                  cause: "launch failed",
                }),
              );
            }
            if (input.threadId !== undefined) {
              createdThreads.add(input.threadId);
            }
            acceptedCommands.add(input.commandId);
            if (failMode === "post-commit" || failMode === "receipts-unreadable") {
              return Effect.fail(
                new ThreadLaunchService.ThreadLaunchError({
                  operation: "verify-thread",
                  commandId: input.commandId,
                  projectId: input.projectId,
                  threadId: input.threadId,
                  cause: "post-commit read failed",
                }),
              );
            }
            return Effect.succeed({
              threadId: input.threadId ?? draftThreadId,
              branch: null,
              worktreePath: null,
              runId: RunId.make("run-draft-1"),
              sequence: 1,
              resumed: false,
              projection: {
                thread: { id: input.threadId ?? draftThreadId },
                runs: [],
                messages: [],
                turnItems: [],
              } as unknown as ThreadLaunchService.ThreadLaunchResult["projection"],
            });
          },
        }),
      ),
    );
  },
);

it.effect(
  "rolls back unsent editUserNode on dispatch failure so retrying the same text notifies the agent, and keeps accepted edits",
  () => {
    const sends: Array<RecordedSend> = [];
    const acceptedCommands = new Set<CommandId>();
    let dispatchMode: "ok" | "fail-before-accept" | "fail-after-accept" = "ok";

    return Effect.gen(function* () {
      const service = yield* TreeChatService.TreeChatService;
      const root = yield* service.postUserNode({
        threadId,
        parentIds: [],
        text: "Original text",
        clientRequestId: "req-edit-rollback-root",
      });

      const receivedFiber = yield* service
        .subscribe(threadId)
        .pipe(Stream.take(3), Stream.runCollect, Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      // Dispatch fails before accepting a receipt -> card text rolls back, no node.updated emitted.
      dispatchMode = "fail-before-accept";
      const preCommitErr = yield* Effect.flip(
        service.editUserNode({
          threadId,
          nodeId: root.node.id,
          text: "Edited text",
          clientRequestId: "req-edit-fail-1",
        }),
      );
      expect(preCommitErr.message).not.toMatch(/^Saved card /);
      expect((yield* service.getTree(threadId)).nodes[0]?.text).toBe("Original text");

      // Retrying the exact same edited text now saves and notifies the agent.
      dispatchMode = "ok";
      const retried = yield* service.editUserNode({
        threadId,
        nodeId: root.node.id,
        text: "Edited text",
        clientRequestId: "req-edit-retry-1",
      });
      expect(retried.node.text).toBe("Edited text");
      expect(sends.at(-1)?.input.text).toContain("Edited text");

      // Dispatch fails AFTER accepting a receipt -> card stays saved, emits node.updated, and reports Saved card.
      dispatchMode = "fail-after-accept";
      const postCommitErr = yield* Effect.flip(
        service.editUserNode({
          threadId,
          nodeId: root.node.id,
          text: "Accepted then errored",
          clientRequestId: "req-edit-fail-2",
        }),
      );
      expect(postCommitErr.message).toMatch(/^Saved card /);
      expect((yield* service.getTree(threadId)).nodes[0]?.text).toBe("Accepted then errored");

      const events = Array.from(
        yield* Fiber.join(receivedFiber),
      ) as ReadonlyArray<TreeChatStreamEvent>;
      expect(events.map((e) => e.type)).toEqual(["snapshot", "node.updated", "node.updated"]);
      if (events[1]?.type === "node.updated" && events[2]?.type === "node.updated") {
        expect(events[1].node.text).toBe("Edited text");
        expect(events[2].node.text).toBe("Accepted then errored");
      }
    }).pipe(
      Effect.provide(
        makeTestLayer({
          enabled: true,
          sends,
          readReceipt: (commandId) =>
            Effect.succeed(
              acceptedCommands.has(commandId)
                ? Option.some({
                    commandId,
                    threadId,
                    commandType: "message.dispatch",
                    acceptedAt: DateTime.makeUnsafe("2026-12-09T00:00:00.000Z"),
                    resultSequence: 1,
                    status: "accepted",
                    error: null,
                  })
                : Option.none(),
            ),
          dispatchToThread: (input) => {
            if (dispatchMode === "fail-before-accept") {
              return Effect.fail(
                new ThreadManagementService.ThreadManagementRunNotFoundError({
                  threadId: input.threadId,
                  runId: RunId.make("run-1"),
                }),
              );
            }
            acceptedCommands.add(input.commandId);
            sends.push({ input });
            if (dispatchMode === "fail-after-accept") {
              return Effect.fail(
                new ThreadManagementService.ThreadManagementRunNotFoundError({
                  threadId: input.threadId,
                  runId: RunId.make("run-1"),
                }),
              );
            }
            return Effect.succeed({
              dispatch: { sequence: 1, storedEvents: [] },
              mode: input.mode,
            });
          },
        }),
      ),
    );
  },
);

it.effect(
  "rejects getTree on deleted threads while keeping archived and draft threads readable",
  () => {
    const deletedThreads = new Set<ThreadId>();
    const archivedThreadId = ThreadId.make("thread-tree-archived");
    const archivedThreads = new Set<ThreadId>([archivedThreadId]);
    return Effect.gen(function* () {
      const service = yield* TreeChatService.TreeChatService;
      yield* service.postUserNode({
        threadId,
        parentIds: [],
        text: "Visible before delete",
        clientRequestId: "req-before-delete",
      });
      expect((yield* service.getTree(threadId)).nodes).toHaveLength(1);

      deletedThreads.add(threadId);
      const err = yield* Effect.flip(service.getTree(threadId));
      expect(err.code).toBe("not_found");
      const outlineErr = yield* Effect.flip(service.getOutline({ threadId }));
      expect(outlineErr.code).toBe("not_found");

      // Archived and never-created draft threads remain readable.
      expect((yield* service.getTree(archivedThreadId)).nodes).toEqual([]);
      expect((yield* service.getTree(ThreadId.make("thread-tree-draft-read"))).nodes).toEqual([]);
    }).pipe(Effect.provide(makeTestLayer({ enabled: true, deletedThreads, archivedThreads })));
  },
);

it.effect(
  "enforces consolidated edit guards, idempotent consolidateSubtree, updated_seq latestSeq, expand editedFromId cleanup, and cycle-safe summary deletion",
  () =>
    Effect.gen(function* () {
      const s = yield* TreeChatService.TreeChatService;
      const sql = yield* SqlClient.SqlClient;
      const postUser = (
        parentIds: ReadonlyArray<TreeNodeId>,
        text: string,
        clientRequestId: string,
        editedFromId?: TreeNodeId,
      ) =>
        s.postUserNode({
          threadId,
          parentIds,
          text,
          clientRequestId,
          ...(editedFromId === undefined ? {} : { editedFromId }),
        });
      const postAsst = (parentIds: ReadonlyArray<TreeNodeId>, text: string) =>
        s.postAssistantNode({ threadId, parentIds, text });
      const nodesById = () =>
        s
          .getTree(threadId)
          .pipe(Effect.map((snap) => new Map(snap.nodes.map((n) => [n.id, n] as const))));

      const root = yield* postUser([], "Root", "cf-root");
      const branch = yield* postUser([root.node.id], "Branch question", "cf-branch");
      const leaf = yield* postAsst([branch.node.id], "Branch answer");

      const cons1 = yield* s.consolidateSubtree({
        threadId,
        rootNodeId: branch.node.id,
        text: "Summary",
        clientRequestId: "cf-cons",
      });
      const cons2 = yield* s.consolidateSubtree({
        threadId,
        rootNodeId: branch.node.id,
        text: "Summary",
        clientRequestId: "cf-cons",
      });
      expect([cons2.node.id, cons2.hiddenIds, cons2.latestSeq]).toEqual([
        cons1.node.id,
        cons1.hiddenIds,
        cons1.latestSeq,
      ]);

      expect(
        (yield* Effect.flip(
          s.editUserNode({
            threadId,
            nodeId: branch.node.id,
            text: "No",
            clientRequestId: "cf-eu",
          }),
        )).code,
      ).toBe("invalid_request");
      expect(
        (yield* Effect.flip(s.editNode({ threadId, nodeId: leaf.node.id, text: "No" }))).code,
      ).toBe("invalid_request");

      const followUp = yield* postAsst([cons1.node.id], "Follow-up");
      const sibling = yield* postUser([root.node.id], "Sibling", "cf-sib", cons1.node.id);
      yield* sql`
        UPDATE fork_tree_chat_nodes SET edited_from_id = ${cons1.node.id}
        WHERE thread_id = ${threadId} AND id = ${branch.node.id}
      `;
      yield* s.expandConsolidated({ threadId, nodeId: cons1.node.id });
      const expanded = yield* nodesById();
      expect(expanded.get(branch.node.id)?.editedFromId).toBeNull();
      expect(expanded.get(sibling.node.id)?.editedFromId).toBe(branch.node.id);
      expect(expanded.get(followUp.node.id)?.parents).toEqual([branch.node.id]);

      const cons3 = yield* s.consolidateSubtree({
        threadId,
        rootNodeId: branch.node.id,
        text: "Summary 2",
      });
      const afterCons3 = yield* postAsst([cons3.node.id], "After summary 2");
      yield* sql`
        UPDATE fork_tree_chat_nodes SET parents_json = ${JSON.stringify([afterCons3.node.id])}
        WHERE thread_id = ${threadId} AND id = ${branch.node.id}
      `;
      yield* s.deleteNodes({ threadId, nodeIds: [cons3.node.id], cascade: false });
      const afterDelete = yield* nodesById();
      expect(afterDelete.get(afterCons3.node.id)?.parents).toEqual([root.node.id]);
      expect(afterDelete.get(branch.node.id)?.consolidatedById).toBeUndefined();

      const agentEdited = yield* s.editNode({ threadId, nodeId: root.node.id, text: "Root v2" });
      const userEdited = yield* s.editUserNode({
        threadId,
        nodeId: root.node.id,
        text: "Root v3",
        clientRequestId: "cf-ue",
      });
      expect(userEdited.node.updatedSeq).toBe(agentEdited.node.updatedSeq);

      yield* sql`DELETE FROM fork_tree_chat_sequences WHERE thread_id = ${threadId}`;
      yield* sql`
        UPDATE fork_tree_chat_nodes SET updated_seq = 99
        WHERE thread_id = ${threadId} AND id = ${root.node.id}
      `;
      expect((yield* s.getTree(threadId)).latestSeq).toBe(99);

      // An existing sequence row behind a card's seq or updated_seq must not report stale
      // latestSeq or reuse a sequence number on the next write.
      yield* sql`
        INSERT INTO fork_tree_chat_sequences (thread_id, latest_seq)
        VALUES (${threadId}, 10)
        ON CONFLICT(thread_id) DO UPDATE SET latest_seq = 10
      `;
      expect((yield* s.getTree(threadId)).latestSeq).toBe(99);
      const afterStale = yield* postAsst([root.node.id], "After stale seq row");
      expect(afterStale.node.seq).toBe(100);
      expect(afterStale.latestSeq).toBe(100);
      expect((yield* s.getTree(threadId, { afterSeq: 99 })).nodes.map((n) => n.id)).toEqual([
        afterStale.node.id,
      ]);

      const plan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT
          (SELECT latest_seq FROM fork_tree_chat_sequences WHERE thread_id = ${threadId}) AS stored_seq,
          MAX(
            COALESCE(
              (SELECT MAX(seq) FROM fork_tree_chat_nodes WHERE thread_id = ${threadId}),
              0
            ),
            COALESCE(
              (SELECT MAX(updated_seq) FROM fork_tree_chat_nodes WHERE thread_id = ${threadId} AND updated_seq IS NOT NULL),
              0
            )
          ) AS max_card_seq
      `;
      const details = plan.map((row) => row.detail);
      expect(
        details.some((detail) =>
          detail.includes("USING COVERING INDEX fork_tree_chat_nodes_thread_seq_idx"),
        ),
      ).toBe(true);
      expect(
        details.some((detail) =>
          detail.includes("USING COVERING INDEX fork_tree_chat_nodes_thread_updated_seq_idx"),
        ),
      ).toBe(true);
    }).pipe(Effect.provide(makeTestLayer({ enabled: true }))),
);
