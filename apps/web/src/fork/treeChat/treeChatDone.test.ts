import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type TreeChatDoneOverride,
  type TreeChatNode,
  type TreeChatReaction,
  TreeNodeId,
} from "@t3tools/contracts/fork/treeChat";
import { describe, expect, it } from "vite-plus/test";

import {
  computeNextManualDoneOverride,
  computeTargetManualDoneOverride,
  computeTreeChatDoneState,
  formatDoneToggleLabel,
  getTreeChatNodeDoneState,
} from "./treeChatDone";
import {
  computeSkeletonMix,
  TREE_CHAT_READ_ZOOM,
  TREE_CHAT_SKELETON_END_ZOOM,
} from "./TreeChatZoomCanvas";

const threadId = ThreadId.make("thread-done-test");

function makeNode(
  id: string,
  seq: number,
  options?: {
    readonly parents?: ReadonlyArray<string>;
    readonly role?: "user" | "assistant";
    readonly quote?: string | null;
    readonly reactions?: ReadonlyArray<TreeChatReaction>;
    readonly doneOverride?: TreeChatDoneOverride | null;
  },
): TreeChatNode {
  return {
    id: TreeNodeId.make(id),
    threadId,
    parents: (options?.parents ?? []).map((parent) => TreeNodeId.make(parent)),
    role: options?.role ?? "assistant",
    text: `Card ${id}`,
    quote: options?.quote ?? null,
    sourceRunId: null,
    editedFromId: null,
    createdAt: `2026-12-14T00:00:0${seq}.000Z`,
    seq,
    reactions: options?.reactions ?? [],
    doneOverride: options?.doneOverride ?? null,
  };
}

describe("treeChatDone auto-derivation and manual override locking", () => {
  it("derives autoDone for user cards only from assistant replies or assistant reactions", () => {
    const userUnanswered = makeNode("u-open", 1, { role: "user" });
    const userWithSelfReply = makeNode("u-self", 2, { role: "user" });
    const userChildOfSelf = makeNode("u-self-child", 3, {
      role: "user",
      parents: ["u-self"],
    });
    const userWithUserReaction = makeNode("u-self-react", 4, {
      role: "user",
      reactions: [{ actor: "user", emoji: "👍", createdAt: "2026-12-14T00:01:00.000Z" }],
    });
    const userWithAssistantReply = makeNode("u-answered", 5, { role: "user" });
    const assistantChild = makeNode("a-reply", 6, {
      role: "assistant",
      parents: ["u-answered"],
    });
    const userWithAssistantReaction = makeNode("u-acked", 7, {
      role: "user",
      reactions: [{ actor: "assistant", emoji: "👀", createdAt: "2026-12-14T00:01:00.000Z" }],
    });

    const stateById = computeTreeChatDoneState([
      userUnanswered,
      userWithSelfReply,
      userChildOfSelf,
      userWithUserReaction,
      userWithAssistantReply,
      assistantChild,
      userWithAssistantReaction,
    ]);

    expect(getTreeChatNodeDoneState(stateById, userUnanswered.id).done).toBe(false);
    expect(getTreeChatNodeDoneState(stateById, userWithSelfReply.id).done).toBe(false);
    expect(getTreeChatNodeDoneState(stateById, userWithUserReaction.id).done).toBe(false);
    expect(getTreeChatNodeDoneState(stateById, userWithAssistantReply.id).done).toBe(true);
    expect(getTreeChatNodeDoneState(stateById, userWithAssistantReaction.id).done).toBe(true);
  });

  it("derives autoDone for assistant cards from non-quote user replies and confirmation emojis only", () => {
    const quoteOnlyAssistant = makeNode("a-quote-only", 1, { role: "assistant" });
    const quoteChild = makeNode("u-quote", 2, {
      role: "user",
      parents: ["a-quote-only"],
      quote: "partial excerpt",
    });

    const fullReplyAssistant = makeNode("a-replied", 3, { role: "assistant" });
    const fullChild = makeNode("u-full", 4, {
      role: "user",
      parents: ["a-replied"],
      quote: null,
    });

    const eyesAssistant = makeNode("a-eyes", 5, {
      role: "assistant",
      reactions: [{ actor: "user", emoji: "👀", createdAt: "2026-12-14T00:01:00.000Z" }],
    });
    const thinkingAssistant = makeNode("a-thinking", 6, {
      role: "assistant",
      reactions: [{ actor: "user", emoji: "🤔", createdAt: "2026-12-14T00:01:00.000Z" }],
    });
    const assistantSelfConfirm = makeNode("a-self-thumb", 7, {
      role: "assistant",
      reactions: [{ actor: "assistant", emoji: "👍", createdAt: "2026-12-14T00:01:00.000Z" }],
    });

    const thumbsUpAssistant = makeNode("a-thumb", 8, {
      role: "assistant",
      reactions: [{ actor: "user", emoji: "👍", createdAt: "2026-12-14T00:01:00.000Z" }],
    });
    const okHandAssistant = makeNode("a-ok", 9, {
      role: "assistant",
      reactions: [{ actor: "user", emoji: "👌", createdAt: "2026-12-14T00:01:00.000Z" }],
    });
    const checkAssistant = makeNode("a-check", 10, {
      role: "assistant",
      reactions: [{ actor: "user", emoji: "✅", createdAt: "2026-12-14T00:01:00.000Z" }],
    });

    const stateById = computeTreeChatDoneState([
      quoteOnlyAssistant,
      quoteChild,
      fullReplyAssistant,
      fullChild,
      eyesAssistant,
      thinkingAssistant,
      assistantSelfConfirm,
      thumbsUpAssistant,
      okHandAssistant,
      checkAssistant,
    ]);

    expect(getTreeChatNodeDoneState(stateById, quoteOnlyAssistant.id).done).toBe(false);
    expect(getTreeChatNodeDoneState(stateById, fullReplyAssistant.id).done).toBe(true);
    expect(getTreeChatNodeDoneState(stateById, eyesAssistant.id).done).toBe(false);
    expect(getTreeChatNodeDoneState(stateById, thinkingAssistant.id).done).toBe(false);
    expect(getTreeChatNodeDoneState(stateById, assistantSelfConfirm.id).done).toBe(false);
    expect(getTreeChatNodeDoneState(stateById, thumbsUpAssistant.id).done).toBe(true);
    expect(getTreeChatNodeDoneState(stateById, okHandAssistant.id).done).toBe(true);
    expect(getTreeChatNodeDoneState(stateById, checkAssistant.id).done).toBe(true);
  });

  it("locks on manual divergence, stays locked across auto changes, and unlocks only when manually toggled back to auto", () => {
    // Initially auto undone -> manual toggle locks to "done".
    const openCard = makeNode("a-1", 1, { role: "assistant" });
    const initial = getTreeChatNodeDoneState(computeTreeChatDoneState([openCard]), openCard.id);
    expect(initial).toEqual({ autoDone: false, done: false, manualOverride: null });
    expect(computeNextManualDoneOverride(initial)).toBe("done");

    // While locked "done", user adds 👍 so autoDone flips to true -> lock stays "done" automatically.
    const lockedDoneWithThumb = makeNode("a-1", 1, {
      role: "assistant",
      doneOverride: "done",
      reactions: [{ actor: "user", emoji: "👍", createdAt: "2026-12-14T00:01:00.000Z" }],
    });
    const afterAutoFlip = getTreeChatNodeDoneState(
      computeTreeChatDoneState([lockedDoneWithThumb]),
      lockedDoneWithThumb.id,
    );
    expect(afterAutoFlip).toEqual({ autoDone: true, done: true, manualOverride: "done" });

    // Manual toggle from locked "done" (autoDone=true) flips to "undone" (diverges from autoDone=true).
    expect(computeNextManualDoneOverride(afterAutoFlip)).toBe("undone");

    // Manual toggle from locked "undone" (autoDone=true) back to done matches autoDone -> unlocks (null).
    const lockedUndone = makeNode("a-1", 1, {
      role: "assistant",
      doneOverride: "undone",
      reactions: [{ actor: "user", emoji: "👍", createdAt: "2026-12-14T00:01:00.000Z" }],
    });
    const lockedUndoneState = getTreeChatNodeDoneState(
      computeTreeChatDoneState([lockedUndone]),
      lockedUndone.id,
    );
    expect(lockedUndoneState).toEqual({ autoDone: true, done: false, manualOverride: "undone" });
    expect(computeNextManualDoneOverride(lockedUndoneState)).toBeNull();
    expect(formatDoneToggleLabel(lockedUndoneState)).toBe("Undone (manual) · Mark done");
    expect(formatDoneToggleLabel({ autoDone: true, done: true, manualOverride: null })).toBe(
      "Done (auto) · Mark undone",
    );
  });

  it("smoothly interpolates skeletonMix from 1 at readable zoom down to 0 at overview zoom", () => {
    expect(computeSkeletonMix(TREE_CHAT_READ_ZOOM)).toBe(1);
    expect(computeSkeletonMix(0.275)).toBeCloseTo(0.5, 4);
    expect(computeSkeletonMix(TREE_CHAT_SKELETON_END_ZOOM)).toBe(0);
    expect(computeSkeletonMix(0.05)).toBe(0);
  });

  it("computes target manual overrides for subtree batch updates while unlocking matches with autoDone", () => {
    expect(
      computeTargetManualDoneOverride({ autoDone: false, done: false, manualOverride: null }, true),
    ).toBe("done");
    expect(
      computeTargetManualDoneOverride(
        { autoDone: true, done: false, manualOverride: "undone" },
        true,
      ),
    ).toBeNull();
    expect(
      computeTargetManualDoneOverride({ autoDone: true, done: true, manualOverride: null }, false),
    ).toBe("undone");
    expect(
      computeTargetManualDoneOverride(
        { autoDone: false, done: true, manualOverride: "done" },
        false,
      ),
    ).toBeNull();
  });
});
