import { ThreadId, TreeNodeId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  getUnseenAssistantNodeIds,
  hasUnseenAssistantNodes,
  markTreeChatThreadSeen,
  reconcileTreeChatSeenState,
  type TreeChatSeenState,
} from "./treeChatUnread";

const threadA = ThreadId.make("thread-unread-a");
const threadB = ThreadId.make("thread-unread-b");

describe("treeChatUnread", () => {
  it("seeds baseline on first snapshot without flagging existing assistant cards", () => {
    const empty: TreeChatSeenState = { seenSeqByThread: {} };
    const nodes = [
      { id: TreeNodeId.make("n1"), role: "user" as const, seq: 1 },
      { id: TreeNodeId.make("n2"), role: "assistant" as const, seq: 2 },
    ];

    expect(hasUnseenAssistantNodes(empty, threadA, nodes)).toBe(false);
    const seeded = reconcileTreeChatSeenState(empty, threadA, 2, false);
    expect(seeded.seenSeqByThread[threadA]).toBe(2);
    expect(hasUnseenAssistantNodes(seeded, threadA, nodes)).toBe(false);
  });

  it("flags new assistant cards while hidden, ignores user cards, and clears on view", () => {
    let seen = reconcileTreeChatSeenState({ seenSeqByThread: {} }, threadA, 2, false);

    // User card at seq 3 stays quiet.
    const withUser = [
      { id: TreeNodeId.make("n1"), role: "user" as const, seq: 1 },
      { id: TreeNodeId.make("n2"), role: "assistant" as const, seq: 2 },
      { id: TreeNodeId.make("n3"), role: "user" as const, seq: 3 },
    ];
    expect(hasUnseenAssistantNodes(seen, threadA, withUser)).toBe(false);

    // Assistant reply at seq 4 while tab is hidden shows unread dot.
    const withAssistant = [
      ...withUser,
      { id: TreeNodeId.make("n4"), role: "assistant" as const, seq: 4 },
    ];
    seen = reconcileTreeChatSeenState(seen, threadA, 4, false);
    expect(hasUnseenAssistantNodes(seen, threadA, withAssistant)).toBe(true);
    expect([...getUnseenAssistantNodeIds(seen, threadA, withAssistant)]).toEqual([
      TreeNodeId.make("n4"),
    ]);
    // Other threads stay independent.
    expect(hasUnseenAssistantNodes(seen, threadB, withAssistant)).toBe(false);

    // Viewing the Tree tab clears the unread dot.
    seen = reconcileTreeChatSeenState(seen, threadA, 4, true);
    expect(hasUnseenAssistantNodes(seen, threadA, withAssistant)).toBe(false);
    expect(markTreeChatThreadSeen(seen, threadA, 2)).toBe(seen);
  });
});
