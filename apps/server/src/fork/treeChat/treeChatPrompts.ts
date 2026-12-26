import {
  collectExclusiveSubtreeIds,
  projectVisibleTreeChatNodes,
} from "@t3tools/contracts/fork/treeChatTopology";
import {
  TREE_CHAT_CONSOLIDATE_TOOL_NAME,
  TREE_CHAT_DELETE_TOOL_NAME,
  TREE_CHAT_EDIT_TOOL_NAME,
  TREE_CHAT_OUTLINE_TOOL_NAME,
  TREE_CHAT_REACT_TOOL_NAME,
  TREE_CHAT_READ_TOOL_NAME,
  TREE_CHAT_REPLY_TOOL_NAME,
  type TreeChatDispatchActionInput,
  type TreeChatError,
  type TreeChatNode,
  type TreeChatReactionEmoji,
  type TreeNodeId,
} from "@t3tools/contracts/fork/treeChat";
import { formatTreeChatNodeText } from "@t3tools/shared/fork/voiceTranscription";
import * as Effect from "effect/Effect";

import { treeChatInvalid, treeChatNotFound } from "./TreeChatStoreSchema.ts";

const PARENT_EXCERPT_MAX_CHARS = 240;

// Must match the private `TREE_CHAT_VOICE_PLACEHOLDERS` literals in `@t3tools/shared/fork/voiceTranscription`.
const VOICE_RECORDING_ATTACHED_PLACEHOLDER =
  "[Voice recording attached, listen to the attached audio file.]";
const VOICE_MESSAGE_ATTACHED_PLACEHOLDER =
  "[Voice message attached, listen to the attached audio file.]";

function excerptText(text: string): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= PARENT_EXCERPT_MAX_CHARS) return singleLine;
  return `${singleLine.slice(0, PARENT_EXCERPT_MAX_CHARS - 1)}…`;
}

const parentLines = (parents: ReadonlyArray<TreeChatNode>, rootLine: string) =>
  parents.length === 0
    ? [rootLine]
    : parents.map(
        (parent) =>
          `Parent \`${parent.id}\` (${parent.role}): "${excerptText(formatTreeChatNodeText(parent))}"`,
      );

const quoteLines = (node: TreeChatNode) =>
  node.quote === null || node.quote.trim().length === 0
    ? []
    : [`Quoted excerpt: "${node.quote.trim()}"`];

export function formatTreeChatUserTriggerPrompt(input: {
  readonly node: TreeChatNode;
  readonly parentNodes: ReadonlyArray<TreeChatNode>;
  readonly editedFromNode?: TreeChatNode | undefined;
}): string {
  const lines: Array<string> = [
    `[Tree Chat] User added card \`${input.node.id}\` on the right-panel Tree Chat canvas.`,
  ];
  lines.push(...parentLines(input.parentNodes, "Parent: (new root card)"));
  if (input.editedFromNode !== undefined) {
    lines.push(
      `Edited sibling of \`${input.editedFromNode.id}\` (history preserved; answer this new sibling).`,
    );
  }
  lines.push(...quoteLines(input.node));
  lines.push("");
  if (input.node.voice === undefined) {
    lines.push(input.node.text);
  } else if (input.node.text.trim().length > 0) {
    lines.push(input.node.text, "", VOICE_RECORDING_ATTACHED_PLACEHOLDER);
  } else {
    lines.push(VOICE_MESSAGE_ATTACHED_PLACEHOLDER);
  }
  lines.push("");
  lines.push(
    `On the Tree Chat canvas: call \`${TREE_CHAT_REACT_TOOL_NAME}\` on \`${input.node.id}\` (without posting a new card) for a simple acknowledgment or agreement. Otherwise reply with \`${TREE_CHAT_REPLY_TOOL_NAME}\` (\`parentId: "${input.node.id}"\` or \`parentIds\`). You can also edit any card's text, quote, or parent links with \`${TREE_CHAT_EDIT_TOOL_NAME}\` (for example \`addParentIds: ["${input.node.id}"]\` to consolidate overlapping branches, \`parentIds\` to replace links, or \`removeParentIds\`), or remove obsolete/duplicate cards with \`${TREE_CHAT_DELETE_TOOL_NAME}\` (default splices children to surviving parents; set \`cascade: true\` to remove an exclusive subtree). Keep normal linear chat replies in left chat only when needed.`,
  );
  return lines.join("\n");
}

export function formatTreeChatUserEditPrompt(input: {
  readonly node: TreeChatNode;
  readonly parentNodes: ReadonlyArray<TreeChatNode>;
  readonly previousText: string;
}): string {
  const lines: Array<string> = [
    `[Tree Chat] User edited card \`${input.node.id}\` in place on the right-panel Tree Chat canvas.`,
  ];
  lines.push(...parentLines(input.parentNodes, "Parent: (root card)"));
  lines.push(`Previous text: "${excerptText(input.previousText)}"`);
  lines.push(...quoteLines(input.node));
  lines.push("");
  lines.push(input.node.text);
  lines.push("");
  lines.push(
    `Respond to the updated text on the Tree Chat canvas: call \`${TREE_CHAT_REACT_TOOL_NAME}\` on \`${input.node.id}\` if a simple acknowledgment suffices, edit any card's text, quote, or parent links in place with \`${TREE_CHAT_EDIT_TOOL_NAME}\`, remove obsolete cards with \`${TREE_CHAT_DELETE_TOOL_NAME}\`, or reply with \`${TREE_CHAT_REPLY_TOOL_NAME}\` (\`parentId: "${input.node.id}"\`). Consolidate overlapping topics rather than repeating answers across branches.`,
  );
  return lines.join("\n");
}

export function formatTreeChatUserReactionFyi(input: {
  readonly node: TreeChatNode;
  readonly emoji: TreeChatReactionEmoji;
  readonly active: boolean;
}): string {
  const verb = input.active ? `reacted ${input.emoji} on` : `removed ${input.emoji} from`;
  return `[Tree Chat] User ${verb} card \`${input.node.id}\` (${input.node.role}): "${excerptText(formatTreeChatNodeText(input.node))}"`;
}

type TreeChatActionPromptInput =
  | {
      readonly action: "card.tldr" | "card.refresh";
      readonly targetNode: TreeChatNode;
    }
  | {
      readonly action: "card.consolidate_subtree";
      readonly targetNode: TreeChatNode;
      readonly subtreeIds: ReadonlyArray<TreeNodeId>;
    }
  | {
      readonly action: "tree.check_gaps" | "tree.organize";
      readonly visibleCardCount: number;
    };

function formatTreeChatActionPrompt(input: TreeChatActionPromptInput): string {
  switch (input.action) {
    case "card.tldr": {
      const targetExcerpt = excerptText(formatTreeChatNodeText(input.targetNode));
      return `[Tree Chat Action: TLDR] Rewrite card \`${input.targetNode.id}\` (${input.targetNode.role}) concisely in place.\nExcerpt: "${targetExcerpt}"\n\nUse \`${TREE_CHAT_READ_TOOL_NAME}\` if needed, then \`${TREE_CHAT_EDIT_TOOL_NAME}\` on \`${input.targetNode.id}\`. Do not post a new card or change its done state.`;
    }
    case "card.refresh": {
      const targetExcerpt = excerptText(formatTreeChatNodeText(input.targetNode));
      return `[Tree Chat Action: Refresh] Update stale details in card \`${input.targetNode.id}\` (${input.targetNode.role}) in place to match latest Tree Chat decisions.\nExcerpt: "${targetExcerpt}"\n\nCheck \`${TREE_CHAT_OUTLINE_TOOL_NAME}\` / \`${TREE_CHAT_READ_TOOL_NAME}\`, then \`${TREE_CHAT_EDIT_TOOL_NAME}\` on \`${input.targetNode.id}\`. Do not post a new card or change its done state.`;
    }
    case "card.consolidate_subtree": {
      const targetExcerpt = excerptText(formatTreeChatNodeText(input.targetNode));
      return `[Tree Chat Action: Consolidate Subtree] Consolidate subtree rooted at \`${input.targetNode.id}\` (${input.subtreeIds.length} visible cards: ${input.subtreeIds.map((id) => `\`${id}\``).join(", ")}) into one summary card.\nRoot excerpt: "${targetExcerpt}"\n\nRead via \`${TREE_CHAT_READ_TOOL_NAME}\` / \`${TREE_CHAT_OUTLINE_TOOL_NAME}\` and call \`${TREE_CHAT_CONSOLIDATE_TOOL_NAME}\` (\`rootNodeId: "${input.targetNode.id}"\`). Original cards stay stored losslessly underneath.`;
    }
    case "tree.check_gaps":
      return `[Tree Chat Action: Check Gaps & Conflicts] Inspect this Tree Chat (${input.visibleCardCount} visible cards) for gaps, open questions, or branch conflicts.\n\nCall \`${TREE_CHAT_OUTLINE_TOOL_NAME}\` first, read branches with \`${TREE_CHAT_READ_TOOL_NAME}\`, and report concrete findings via \`${TREE_CHAT_REPLY_TOOL_NAME}\` (or left chat).`;
    case "tree.organize":
      return `[Tree Chat Action: Organize Tree] Review and tidy this Tree Chat (${input.visibleCardCount} visible cards): refresh stale cards, remove duplicates, and consolidate settled subtrees.\n\nCall \`${TREE_CHAT_OUTLINE_TOOL_NAME}\` first, inspect via \`${TREE_CHAT_READ_TOOL_NAME}\`, and apply updates with \`${TREE_CHAT_EDIT_TOOL_NAME}\`, \`${TREE_CHAT_CONSOLIDATE_TOOL_NAME}\`, or \`${TREE_CHAT_DELETE_TOOL_NAME}\`.`;
  }
}

export const resolveTreeChatActionPrompt = Effect.fn("treeChatPrompts.resolveActionPrompt")(
  function* (
    input: Pick<TreeChatDispatchActionInput, "action" | "nodeId">,
    allNodes: ReadonlyArray<TreeChatNode>,
  ): Effect.fn.Return<string, TreeChatError> {
    const visible = projectVisibleTreeChatNodes(allNodes).nodes;
    if (input.action === "tree.check_gaps" || input.action === "tree.organize") {
      if (visible.length === 0) return yield* treeChatInvalid("Tree Chat canvas has no cards.");
      return formatTreeChatActionPrompt({
        action: input.action,
        visibleCardCount: visible.length,
      });
    }
    if (!input.nodeId) {
      return yield* treeChatInvalid(`Action ${input.action} requires a nodeId.`);
    }
    const targetNode = visible.find((n) => n.id === input.nodeId);
    if (!targetNode) {
      return yield* treeChatNotFound(`Visible Tree Chat card ${input.nodeId} was not found.`);
    }
    if (input.action !== "card.consolidate_subtree") {
      return formatTreeChatActionPrompt({ action: input.action, targetNode });
    }
    const subtreeIds = collectExclusiveSubtreeIds(visible, targetNode.id);
    if (subtreeIds.length < 2) {
      return yield* treeChatInvalid(`Card ${targetNode.id} has no visible exclusive descendants.`);
    }
    return formatTreeChatActionPrompt({ action: input.action, targetNode, subtreeIds });
  },
);
