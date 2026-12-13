import type { EnvironmentId, ThreadId, TreeChatNode, TreeNodeId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { useLocalStorage } from "../../hooks/useLocalStorage";

/** Browser-local seen sequence watermark per thread for read-only unread dots. */
export interface TreeChatSeenState {
  readonly seenSeqByThread: Readonly<Record<string, number>>;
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
 * Assistant cards with `seq` strictly above this browser's seen watermark trigger the read-only
 * emerald dot. User cards never trigger unread dots.
 */
export function hasUnseenAssistantNodes(
  seen: TreeChatSeenState,
  threadId: ThreadId,
  nodes: ReadonlyArray<Pick<TreeChatNode, "role" | "seq">>,
): boolean {
  if (!isTreeChatThreadInitialized(seen, threadId)) return false;
  const seenSeq = seen.seenSeqByThread[threadId] ?? 0;
  return nodes.some((node) => node.role === "assistant" && node.seq > seenSeq);
}

const EMPTY_UNSEEN_NODE_IDS: ReadonlySet<TreeNodeId> = new Set();

interface CachedUnseenEntry {
  readonly seenSeq: number;
  readonly result: ReadonlySet<TreeNodeId>;
}

const unseenIdsByNodesCache = new WeakMap<
  ReadonlyArray<Pick<TreeChatNode, "id" | "role" | "seq">>,
  CachedUnseenEntry
>();

export function getUnseenAssistantNodeIds(
  seen: TreeChatSeenState,
  threadId: ThreadId,
  nodes: ReadonlyArray<Pick<TreeChatNode, "id" | "role" | "seq">>,
): ReadonlySet<TreeNodeId> {
  if (!isTreeChatThreadInitialized(seen, threadId)) return EMPTY_UNSEEN_NODE_IDS;
  const seenSeq = seen.seenSeqByThread[threadId] ?? 0;
  const cached = unseenIdsByNodesCache.get(nodes);
  if (cached !== undefined && cached.seenSeq === seenSeq) {
    return cached.result;
  }
  let unseen: Set<TreeNodeId> | null = null;
  for (const node of nodes) {
    if (node.role === "assistant" && node.seq > seenSeq) {
      unseen ??= new Set();
      unseen.add(node.id);
    }
  }
  const result: ReadonlySet<TreeNodeId> = unseen ?? EMPTY_UNSEEN_NODE_IDS;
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
  return visibleWidth > 16 && visibleHeight > 16;
}

export function useTreeChatSeenState(environmentId: EnvironmentId) {
  return useLocalStorage(
    `t3code:fork:tree-chat:seen:${environmentId}`,
    EMPTY_TREE_CHAT_SEEN_STATE,
    TreeChatSeenStateSchema,
  );
}
