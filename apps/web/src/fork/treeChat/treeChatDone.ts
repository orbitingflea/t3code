import {
  computeTreeChatDoneStateMap,
  type TreeChatNodeDoneState,
} from "@t3tools/contracts/fork/treeChatTopology";
import type {
  TreeChatDoneOverride,
  TreeChatNode,
  TreeNodeId,
} from "@t3tools/contracts/fork/treeChat";

export type { TreeChatNodeDoneState };

const DEFAULT_DONE_STATE: TreeChatNodeDoneState = {
  autoDone: false,
  done: false,
  manualOverride: null,
};

const doneStateCache = new WeakMap<
  ReadonlyArray<TreeChatNode>,
  ReadonlyMap<TreeNodeId, TreeChatNodeDoneState>
>();

/**
 * Derives per-card done state from replies, confirmation reactions (👍/👌/✅), and manual locks.
 * Quote-replies and non-confirm reactions do not auto-complete; persisted overrides always win.
 */
export function computeTreeChatDoneState(
  nodes: ReadonlyArray<TreeChatNode>,
): ReadonlyMap<TreeNodeId, TreeChatNodeDoneState> {
  const cached = doneStateCache.get(nodes);
  if (cached !== undefined) return cached;
  const byId = computeTreeChatDoneStateMap(nodes);
  doneStateCache.set(nodes, byId);
  return byId;
}

export function getTreeChatNodeDoneState(
  doneById: ReadonlyMap<TreeNodeId, TreeChatNodeDoneState>,
  nodeId: TreeNodeId,
): TreeChatNodeDoneState {
  return doneById.get(nodeId) ?? DEFAULT_DONE_STATE;
}

/**
 * Computes the next persisted `doneOverride` for a manual toggle:
 * flipping away from `autoDone` locks to `"done"` or `"undone"`;
 * flipping back to match `autoDone` clears the lock (`null`) to restore auto-derivation.
 */
export function computeNextManualDoneOverride(
  state: TreeChatNodeDoneState,
): TreeChatDoneOverride | null {
  return computeTargetManualDoneOverride(state, !state.done);
}

/**
 * Computes the persisted `doneOverride` needed to force a card to `targetDone` while still
 * unlocking back to auto-derivation when `targetDone` matches `state.autoDone`.
 */
export function computeTargetManualDoneOverride(
  state: TreeChatNodeDoneState,
  targetDone: boolean,
): TreeChatDoneOverride | null {
  if (targetDone === state.autoDone) return null;
  return targetDone ? "done" : "undone";
}

export function formatDoneToggleLabel(state: TreeChatNodeDoneState): string {
  const status = state.done ? "Done" : "Undone";
  const mode = state.manualOverride !== null ? "manual" : "auto";
  const nextAction = state.done ? "Mark undone" : "Mark done";
  return `${status} (${mode}) · ${nextAction}`;
}
