import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { type TreeChatReaction, TreeNodeId } from "@t3tools/contracts/fork/treeChat";
import { describe, expect, it } from "vite-plus/test";

import {
  getPinnedUnreadNodeIds,
  getUnseenAssistantNodeIds,
  hasOffscreenTreeNodes,
  hasUnreadTreeChatNodes,
  isTreeNodePinnedUnread,
  markTreeChatThreadSeen,
  reconcileTreeChatSeenState,
  type TreeChatSeenState,
} from "./treeChatUnread";

const threadA = ThreadId.make("thread-unread-a");
const threadB = ThreadId.make("thread-unread-b");

const userEyeReaction: TreeChatReaction = {
  actor: "user",
  emoji: "👀",
  createdAt: "2026-12-13T00:00:00.000Z",
};

const assistantEyeReaction: TreeChatReaction = {
  actor: "assistant",
  emoji: "👀",
  createdAt: "2026-12-13T00:00:01.000Z",
};

const userThumbsReaction: TreeChatReaction = {
  actor: "user",
  emoji: "👍",
  createdAt: "2026-12-13T00:00:02.000Z",
};

describe("treeChatUnread", () => {
  it("seeds baseline on first snapshot without flagging existing assistant cards", () => {
    const empty: TreeChatSeenState = { seenSeqByThread: {} };
    const nodes = [
      { id: TreeNodeId.make("n1"), role: "user" as const, seq: 1, reactions: [] },
      { id: TreeNodeId.make("n2"), role: "assistant" as const, seq: 2, reactions: [] },
    ];

    expect(hasUnreadTreeChatNodes(empty, threadA, nodes)).toBe(false);
    const seeded = reconcileTreeChatSeenState(empty, threadA, 2, false);
    expect(seeded.seenSeqByThread[threadA]).toBe(2);
    expect(hasUnreadTreeChatNodes(seeded, threadA, nodes)).toBe(false);
  });

  it("flags new assistant cards while hidden, ignores user cards, and clears on view", () => {
    let seen = reconcileTreeChatSeenState({ seenSeqByThread: {} }, threadA, 2, false);

    // User card at seq 3 stays quiet.
    const withUser = [
      { id: TreeNodeId.make("n1"), role: "user" as const, seq: 1, reactions: [] },
      { id: TreeNodeId.make("n2"), role: "assistant" as const, seq: 2, reactions: [] },
      { id: TreeNodeId.make("n3"), role: "user" as const, seq: 3, reactions: [] },
    ];
    expect(hasUnreadTreeChatNodes(seen, threadA, withUser)).toBe(false);

    // Assistant reply at seq 4 while tab is hidden shows unread dot.
    const withAssistant = [
      ...withUser,
      { id: TreeNodeId.make("n4"), role: "assistant" as const, seq: 4, reactions: [] },
    ];
    seen = reconcileTreeChatSeenState(seen, threadA, 4, false);
    expect(hasUnreadTreeChatNodes(seen, threadA, withAssistant)).toBe(true);
    expect([...getUnseenAssistantNodeIds(seen, threadA, withAssistant)]).toEqual([
      TreeNodeId.make("n4"),
    ]);
    // Other threads stay independent.
    expect(hasUnreadTreeChatNodes(seen, threadB, withAssistant)).toBe(false);

    // Viewing the Tree tab clears the unread dot.
    seen = reconcileTreeChatSeenState(seen, threadA, 4, true);
    expect(hasUnreadTreeChatNodes(seen, threadA, withAssistant)).toBe(false);
    expect(markTreeChatThreadSeen(seen, threadA, 2)).toBe(seen);
  });

  it("pins any card unread on user 👀 regardless of seen state, ignoring assistant 👀", () => {
    const empty: TreeChatSeenState = { seenSeqByThread: {} };
    const seen = reconcileTreeChatSeenState(empty, threadA, 3, true);

    expect(isTreeNodePinnedUnread({ reactions: [] })).toBe(false);
    expect(isTreeNodePinnedUnread({ reactions: [assistantEyeReaction] })).toBe(false);
    expect(isTreeNodePinnedUnread({ reactions: [userThumbsReaction] })).toBe(false);
    expect(isTreeNodePinnedUnread({ reactions: [userEyeReaction] })).toBe(true);
    expect(isTreeNodePinnedUnread({ reactions: [assistantEyeReaction, userEyeReaction] })).toBe(
      true,
    );

    const n1 = TreeNodeId.make("p1");
    const n2 = TreeNodeId.make("p2");
    const n3 = TreeNodeId.make("p3");

    const assistantEyeOnly = [
      { id: n1, role: "user" as const, seq: 1, reactions: [assistantEyeReaction] },
      { id: n2, role: "assistant" as const, seq: 2, reactions: [assistantEyeReaction] },
    ];
    expect(hasUnreadTreeChatNodes(empty, threadA, assistantEyeOnly)).toBe(false);
    expect(hasUnreadTreeChatNodes(seen, threadA, assistantEyeOnly)).toBe(false);
    expect(getPinnedUnreadNodeIds(assistantEyeOnly).size).toBe(0);

    const userPinnedNodes = [
      { id: n1, role: "user" as const, seq: 1, reactions: [userEyeReaction] },
      { id: n2, role: "assistant" as const, seq: 2, reactions: [assistantEyeReaction] },
      {
        id: n3,
        role: "assistant" as const,
        seq: 3,
        reactions: [assistantEyeReaction, userEyeReaction],
      },
    ];
    expect(hasUnreadTreeChatNodes(empty, threadA, userPinnedNodes)).toBe(true);
    expect(hasUnreadTreeChatNodes(seen, threadA, userPinnedNodes)).toBe(true);
    expect([...getPinnedUnreadNodeIds(userPinnedNodes)]).toEqual([n1, n3]);
    expect(getPinnedUnreadNodeIds(userPinnedNodes)).toBe(getPinnedUnreadNodeIds(userPinnedNodes));
  });

  it("detects when pinned unread cards sit outside the visible viewport", () => {
    const n1 = TreeNodeId.make("off-1");
    const n2 = TreeNodeId.make("off-2");
    const nodeById = new Map([
      [n1, { x: 40, y: 40, width: 320, height: 120 }],
      [n2, { x: 1200, y: 40, width: 320, height: 120 }],
    ]);

    expect(
      hasOffscreenTreeNodes({
        nodeIds: new Set(),
        nodeById,
        cameraX: 0,
        cameraY: 0,
        zoom: 1,
        viewportWidth: 800,
        viewportHeight: 600,
      }),
    ).toBe(false);

    expect(
      hasOffscreenTreeNodes({
        nodeIds: new Set([n2]),
        nodeById,
        cameraX: 0,
        cameraY: 0,
        zoom: 1,
        viewportWidth: 0,
        viewportHeight: 0,
      }),
    ).toBe(false);

    expect(
      hasOffscreenTreeNodes({
        nodeIds: new Set([n1]),
        nodeById,
        cameraX: 0,
        cameraY: 0,
        zoom: 1,
        viewportWidth: 800,
        viewportHeight: 600,
      }),
    ).toBe(false);

    expect(
      hasOffscreenTreeNodes({
        nodeIds: new Set([n1, n2]),
        nodeById,
        cameraX: 0,
        cameraY: 0,
        zoom: 1,
        viewportWidth: 800,
        viewportHeight: 600,
      }),
    ).toBe(true);

    expect(
      hasOffscreenTreeNodes({
        nodeIds: new Set([n2]),
        nodeById,
        cameraX: -1000,
        cameraY: 0,
        zoom: 1,
        viewportWidth: 800,
        viewportHeight: 600,
      }),
    ).toBe(false);

    // Overview zoom where scaled card height is under 16px still counts on-screen cards as visible.
    expect(
      hasOffscreenTreeNodes({
        nodeIds: new Set([n1]),
        nodeById: new Map([[n1, { x: 40, y: 40, width: 320, height: 80 }]]),
        cameraX: 100,
        cameraY: 100,
        zoom: 0.15,
        viewportWidth: 800,
        viewportHeight: 600,
      }),
    ).toBe(false);
    expect(
      hasOffscreenTreeNodes({
        nodeIds: new Set([n2]),
        nodeById: new Map([[n2, { x: 8000, y: 40, width: 320, height: 80 }]]),
        cameraX: 0,
        cameraY: 0,
        zoom: 0.15,
        viewportWidth: 800,
        viewportHeight: 600,
      }),
    ).toBe(true);
  });

  it("refreshes unread state on agent in-place updates (updatedSeq > seq) and ignores hidden consolidated cards", () => {
    const seen = reconcileTreeChatSeenState({ seenSeqByThread: {} }, threadA, 4, true);
    const n1 = TreeNodeId.make("upd-1");
    const n2 = TreeNodeId.make("upd-2");
    const hidden = TreeNodeId.make("upd-hidden");
    const summary = TreeNodeId.make("upd-summary");

    // In-place update on an existing card (updatedSeq > seq) lights up unread again; hidden cards stay ignored.
    const nodes = [
      { id: n1, role: "assistant" as const, seq: 2, updatedSeq: 5, reactions: [] },
      { id: n2, role: "user" as const, seq: 3, updatedSeq: 6, reactions: [] },
      {
        id: hidden,
        role: "assistant" as const,
        seq: 7,
        reactions: [userEyeReaction],
        consolidatedById: summary,
      },
    ];
    expect(hasUnreadTreeChatNodes(seen, threadA, nodes)).toBe(true);
    expect([...getUnseenAssistantNodeIds(seen, threadA, nodes)]).toEqual([n1, n2]);
    expect([...getPinnedUnreadNodeIds(nodes)]).toEqual([]);
  });
});
