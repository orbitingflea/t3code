import { getTreeNodeUpdatedSeq, isTreeNodeVisible } from "@t3tools/contracts/fork/treeChatTopology";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  TreeChatNode,
  TreeChatReactionEmoji,
  TreeNodeId,
} from "@t3tools/contracts/fork/treeChat";
import * as Schema from "effect/Schema";

import { useLocalStorage } from "../../hooks/useLocalStorage";

const TREE_CHAT_PINNED_UNREAD_EMOJI: TreeChatReactionEmoji = "👀";

/** Browser-local seen sequence watermark per thread for read-only unread dots. */
export interface TreeChatSeenState {
  readonly seenSeqByThread: Readonly<Record<string, number>>;
}

type TreeChatUnreadNode = Pick<
  TreeChatNode,
  "role" | "seq" | "updatedSeq" | "reactions" | "consolidatedById"
>;

function isNodeUnreadAtSeenSeq(
  node: Pick<TreeChatNode, "role" | "seq" | "updatedSeq" | "consolidatedById">,
  seenSeq: number,
): boolean {
  if (!isTreeNodeVisible(node)) return false;
  const updatedSeq = getTreeNodeUpdatedSeq(node);
  if (node.role === "assistant") {
    return updatedSeq > seenSeq;
  }
  return updatedSeq > node.seq && updatedSeq > seenSeq;
}

const EMPTY_TREE_CHAT_SEEN_STATE: TreeChatSeenState = {
  seenSeqByThread: {},
};

const TreeChatSeenStateSchema = Schema.Struct({
  seenSeqByThread: Schema.Record(Schema.String, Schema.Number),
});

export function isTreeChatThreadInitialized(seen: TreeChatSeenState, threadId: ThreadId): boolean {
  return Object.hasOwn(seen.seenSeqByThread, threadId);
}

/**
 * A card with the user's 👀 reaction stays pinned unread across visits, browsers, and
 * Dim Resolved until the user removes it. Assistant 👀 reactions do not pin unread.
 */
export function isTreeNodePinnedUnread(node: Pick<TreeChatNode, "reactions">): boolean {
  return node.reactions.some(
    (reaction) => reaction.actor === "user" && reaction.emoji === TREE_CHAT_PINNED_UNREAD_EMOJI,
  );
}

/**
 * Returns true if any card is pinned unread by the user's 👀 reaction, or if an initialized
 * thread has an assistant card with `seq` strictly above this browser's seen watermark.
 */
export function hasUnreadTreeChatNodes(
  seen: TreeChatSeenState,
  threadId: ThreadId,
  nodes: ReadonlyArray<TreeChatUnreadNode>,
): boolean {
  const initialized = isTreeChatThreadInitialized(seen, threadId);
  const seenSeq = initialized ? (seen.seenSeqByThread[threadId] ?? 0) : Number.POSITIVE_INFINITY;
  return nodes.some(
    (node) =>
      isTreeNodeVisible(node) &&
      (isTreeNodePinnedUnread(node) || (initialized && isNodeUnreadAtSeenSeq(node, seenSeq))),
  );
}

const EMPTY_NODE_IDS: ReadonlySet<TreeNodeId> = new Set();

const pinnedUnreadIdsByNodesCache = new WeakMap<
  ReadonlyArray<Pick<TreeChatNode, "id" | "reactions" | "consolidatedById">>,
  ReadonlySet<TreeNodeId>
>();

export function getPinnedUnreadNodeIds(
  nodes: ReadonlyArray<Pick<TreeChatNode, "id" | "reactions" | "consolidatedById">>,
): ReadonlySet<TreeNodeId> {
  const cached = pinnedUnreadIdsByNodesCache.get(nodes);
  if (cached !== undefined) return cached;
  let pinned: Set<TreeNodeId> | null = null;
  for (const node of nodes) {
    if (isTreeNodeVisible(node) && isTreeNodePinnedUnread(node)) {
      pinned ??= new Set();
      pinned.add(node.id);
    }
  }
  const result: ReadonlySet<TreeNodeId> = pinned ?? EMPTY_NODE_IDS;
  pinnedUnreadIdsByNodesCache.set(nodes, result);
  return result;
}

interface CachedUnseenEntry {
  readonly seenSeq: number;
  readonly result: ReadonlySet<TreeNodeId>;
}

const unseenIdsByNodesCache = new WeakMap<
  ReadonlyArray<Pick<TreeChatNode, "id" | "role" | "seq" | "updatedSeq" | "consolidatedById">>,
  CachedUnseenEntry
>();

export function getUnseenAssistantNodeIds(
  seen: TreeChatSeenState,
  threadId: ThreadId,
  nodes: ReadonlyArray<
    Pick<TreeChatNode, "id" | "role" | "seq" | "updatedSeq" | "consolidatedById">
  >,
): ReadonlySet<TreeNodeId> {
  if (!isTreeChatThreadInitialized(seen, threadId)) return EMPTY_NODE_IDS;
  const seenSeq = seen.seenSeqByThread[threadId] ?? 0;
  const cached = unseenIdsByNodesCache.get(nodes);
  if (cached !== undefined && cached.seenSeq === seenSeq) {
    return cached.result;
  }
  let unseen: Set<TreeNodeId> | null = null;
  for (const node of nodes) {
    if (isNodeUnreadAtSeenSeq(node, seenSeq)) {
      unseen ??= new Set();
      unseen.add(node.id);
    }
  }
  const result: ReadonlySet<TreeNodeId> = unseen ?? EMPTY_NODE_IDS;
  unseenIdsByNodesCache.set(nodes, { seenSeq, result });
  return result;
}

export function markTreeChatThreadSeen(
  seen: TreeChatSeenState,
  threadId: ThreadId,
  latestSeq: number,
): TreeChatSeenState {
  const existing = seen.seenSeqByThread[threadId];
  const nextSeq = existing === undefined ? latestSeq : Math.max(existing, latestSeq);
  if (existing === nextSeq) return seen;
  return {
    seenSeqByThread: {
      ...seen.seenSeqByThread,
      [threadId]: nextSeq,
    },
  };
}

/**
 * Folds a loaded snapshot into seen state:
 * - First snapshot for a thread seeds the baseline (`latestSeq`) so existing history stays quiet.
 * - While the Tree panel is visible, advances seen watermark to `latestSeq`.
 * - While hidden, leaves the watermark unchanged so newly arriving assistant cards show the dot.
 */
export function reconcileTreeChatSeenState(
  seen: TreeChatSeenState,
  threadId: ThreadId,
  latestSeq: number,
  visible: boolean,
): TreeChatSeenState {
  if (!isTreeChatThreadInitialized(seen, threadId)) {
    return markTreeChatThreadSeen(seen, threadId, latestSeq);
  }
  if (!visible) return seen;
  return markTreeChatThreadSeen(seen, threadId, latestSeq);
}

export function isTreeCardVisibleInViewport(input: {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly cameraX: number;
  readonly cameraY: number;
  readonly zoom: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
}): boolean {
  if (input.viewportWidth <= 0 || input.viewportHeight <= 0) return false;
  const screenLeft = input.x * input.zoom + input.cameraX;
  const screenRight = (input.x + input.width) * input.zoom + input.cameraX;
  const screenTop = input.y * input.zoom + input.cameraY;
  const screenBottom = (input.y + input.height) * input.zoom + input.cameraY;
  const visibleWidth = Math.min(screenRight, input.viewportWidth) - Math.max(screenLeft, 0);
  const visibleHeight = Math.min(screenBottom, input.viewportHeight) - Math.max(screenTop, 0);
  const minVisibleWidth = Math.min(16, Math.max(0, (screenRight - screenLeft) * 0.5));
  const minVisibleHeight = Math.min(16, Math.max(0, (screenBottom - screenTop) * 0.5));
  return visibleWidth > minVisibleWidth && visibleHeight > minVisibleHeight;
}

export function hasOffscreenTreeNodes(input: {
  readonly nodeIds: ReadonlySet<TreeNodeId>;
  readonly nodeById: ReadonlyMap<
    TreeNodeId,
    {
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
    }
  >;
  readonly cameraX: number;
  readonly cameraY: number;
  readonly zoom: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
}): boolean {
  if (input.nodeIds.size === 0 || input.viewportWidth <= 0 || input.viewportHeight <= 0) {
    return false;
  }
  for (const id of input.nodeIds) {
    const placed = input.nodeById.get(id);
    if (placed === undefined) continue;
    if (
      !isTreeCardVisibleInViewport({
        x: placed.x,
        y: placed.y,
        width: placed.width,
        height: placed.height,
        cameraX: input.cameraX,
        cameraY: input.cameraY,
        zoom: input.zoom,
        viewportWidth: input.viewportWidth,
        viewportHeight: input.viewportHeight,
      })
    ) {
      return true;
    }
  }
  return false;
}

export function useTreeChatSeenState(environmentId: EnvironmentId) {
  return useLocalStorage(
    `t3code:fork:tree-chat:seen:${environmentId}`,
    EMPTY_TREE_CHAT_SEEN_STATE,
    TreeChatSeenStateSchema,
  );
}
