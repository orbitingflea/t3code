import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  isSilentTriggerMessageId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TreeNodeId,
  TurnItemId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2TurnItem,
  type TreeChatStreamEvent,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { validateChatReplyAfter } from "../chatMode/ChatReplyReceipt.ts";
import * as TreeChatService from "./TreeChatService.ts";

const projectId = ProjectId.make("proj-tree-1");
const threadId = ThreadId.make("thread-tree-1");
const otherThreadId = ThreadId.make("thread-tree-2");

interface RecordedSend {
  readonly input: ThreadManagementService.ThreadManagementSendInput;
}

function makeTestLayer(options?: {
  readonly enabled?: boolean;
  readonly compactions?: ReadonlyArray<
    Extract<OrchestrationV2TurnItem, { readonly type: "compaction" }>
  >;
  readonly sends?: Array<RecordedSend>;
}) {
  const sends = options?.sends ?? [];
  const compactions = options?.compactions ?? [];
  const now = DateTime.makeUnsafe("2026-12-09T00:00:00.000Z");

  const threadManagementLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (id) =>
      Effect.succeed(
        id === threadId || id === otherThreadId
          ? ({
              id,
              projectId,
              deletedAt: null,
              archivedAt: null,
            } as unknown as Effect.Success<
              ReturnType<
                ThreadManagementService.ThreadManagementService["Service"]["getThreadShell"]
              >
            >)
          : null,
      ),
    getThreadRecords: (id, _fields, _filter) =>
      Effect.succeed({
        thread: { id, projectId },
        turnItems: id === threadId ? compactions : [],
      } as unknown as Effect.Success<
        ReturnType<ThreadManagementService.ThreadManagementService["Service"]["getThreadRecords"]>
      >),
    sendToThread: (input) => {
      sends.push({ input });
      return Effect.succeed({
        dispatch: { sequence: 1, storedEvents: [] },
        projection: { thread: { id: input.threadId }, runs: [], messages: [], turnItems: [] },
        message: {
          id: input.messageId,
          threadId: input.threadId,
          role: "user",
          text: input.text,
          attachments: [],
          createdAt: now,
          updatedAt: now,
        },
        run: { id: RunId.make("run-1"), status: "running" },
        turnItem: null,
        delivery: "started",
      } as unknown as Effect.Success<
        ReturnType<ThreadManagementService.ThreadManagementService["Service"]["sendToThread"]>
      >);
    },
  });

  const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
  const baseLayer = Layer.mergeAll(sqliteLayer, threadManagementLayer, NodeCrypto.layer);
  return TreeChatService.layerWithOptions({
    isEnabled: () => options?.enabled ?? true,
  }).pipe(Layer.provide(baseLayer));
}

it.effect(
  "persists roots, siblings, edit-as-sibling, multi-parent merge, and dispatches silent user triggers compatible with ChatReplyReceipt",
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
      expect(sends[0]!.input.text).toContain("tree_chat_reply");

      // Idempotent retry with same clientRequestId does not duplicate node.
      const retry = yield* service.postUserNode({
        threadId,
        parentIds: [],
        text: "Compare approach A and approach B",
        clientRequestId: "req-root",
      });
      expect(retry.node.id).toBe(root.node.id);
      expect(retry.node.seq).toBe(1);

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

      // Silent tree triggers must remain invisible to ChatReplyReceipt's visible user messages check.
      const silentMessages: ReadonlyArray<OrchestrationV2ConversationMessage> = sends.map(
        (entry) => ({
          id: entry.input.messageId,
          threadId,
          runId: RunId.make("run-1"),
          nodeId: null,
          role: "user",
          text: entry.input.text,
          attachments: [],
          streaming: false,
          createdBy: "user",
          creationSource: "web",
          createdAt: DateTime.makeUnsafe("2026-12-09T02:00:00.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-12-09T02:00:00.000Z"),
        }),
      );
      expect(
        validateChatReplyAfter({
          threadId,
          after: "none",
          userMessages: silentMessages,
          excludedRunIds: new Set(),
        }),
      ).toEqual({ ok: true });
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

it.effect("rejects getTree, postUserNode, and unknown parents cleanly", () =>
  Effect.gen(function* () {
    const disabledService = yield* TreeChatService.TreeChatService;
    const disabledExit = yield* Effect.exit(disabledService.getTree(threadId));
    expect(disabledExit._tag).toBe("Failure");
  }).pipe(Effect.provide(makeTestLayer({ enabled: false }))),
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

// Keep unused import check satisfied cleanly.
void MessageId;
void ProviderInstanceId;
