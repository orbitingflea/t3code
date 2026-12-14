import {
  TREE_CHAT_CONFIRM_REACTION_EMOJIS,
  type TreeChatDoneOverride,
  type TreeChatNode,
  type TreeChatReactionEmoji,
  type TreeNodeId,
} from "@t3tools/contracts";

const CONFIRM_REACTION_SET: ReadonlySet<TreeChatReactionEmoji> = new Set(
  TREE_CHAT_CONFIRM_REACTION_EMOJIS,
);

export interface TreeChatNodeDoneState {
  readonly autoDone: boolean;
  readonly done: boolean;
  readonly manualOverride: TreeChatDoneOverride | null;
}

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

  const parentHasAssistantChild = new Set<TreeNodeId>();
  const parentHasNonQuoteUserChild = new Set<TreeNodeId>();

  for (const node of nodes) {
    if (node.role === "assistant") {
      for (const parentId of node.parents) {
        parentHasAssistantChild.add(parentId);
      }
    } else if (node.quote === null || node.quote.trim().length === 0) {
      for (const parentId of node.parents) {
        parentHasNonQuoteUserChild.add(parentId);
      }
    }
  }

  const byId = new Map<TreeNodeId, TreeChatNodeDoneState>();
  for (const node of nodes) {
    const autoDone =
      node.role === "user"
        ? parentHasAssistantChild.has(node.id) ||
          node.reactions.some((reaction) => reaction.actor === "assistant")
        : parentHasNonQuoteUserChild.has(node.id) ||
          node.reactions.some(
            (reaction) => reaction.actor === "user" && CONFIRM_REACTION_SET.has(reaction.emoji),
          );
    const manualOverride = node.doneOverride;
    const done = manualOverride === "done" ? true : manualOverride === "undone" ? false : autoDone;
    byId.set(node.id, { autoDone, done, manualOverride });
  }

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
  const nextDone = !state.done;
  if (nextDone === state.autoDone) return null;
  return nextDone ? "done" : "undone";
}

export function formatDoneToggleLabel(state: TreeChatNodeDoneState): string {
  const status = state.done ? "Done" : "Undone";
  const mode = state.manualOverride !== null ? "manual" : "auto";
  const nextAction = state.done ? "Mark undone" : "Mark done";
  return `${status} (${mode}) · ${nextAction}`;
}
