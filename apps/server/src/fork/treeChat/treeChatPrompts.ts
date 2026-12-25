import {
  TREE_CHAT_CONSOLIDATE_TOOL_NAME,
  TREE_CHAT_DELETE_TOOL_NAME,
  TREE_CHAT_EDIT_TOOL_NAME,
  TREE_CHAT_OUTLINE_TOOL_NAME,
  TREE_CHAT_REACT_TOOL_NAME,
  TREE_CHAT_READ_TOOL_NAME,
  TREE_CHAT_REPLY_TOOL_NAME,
  type TreeChatActionKind,
  type TreeChatNode,
  type TreeChatReactionEmoji,
  type TreeNodeId,
} from "@t3tools/contracts/fork/treeChat";
import { formatTreeChatNodeText } from "@t3tools/shared/fork/voiceTranscription";

const PARENT_EXCERPT_MAX_CHARS = 240;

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
    lines.push(
      input.node.text,
      "",
      "[Voice recording attached, listen to the attached audio file.]",
    );
  } else {
    lines.push("[Voice message attached, listen to the attached audio file.]");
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

export function formatTreeChatActionPrompt(input: {
  readonly action: TreeChatActionKind;
  readonly targetNode?: TreeChatNode | undefined;
  readonly subtreeIds?: ReadonlyArray<TreeNodeId> | undefined;
  readonly visibleCardCount: number;
}): string {
  const n = input.targetNode;
  const targetExcerpt = n ? excerptText(formatTreeChatNodeText(n)) : "";
  switch (input.action) {
    case "card.tldr":
      return `[Tree Chat Action: TLDR] Rewrite card \`${n!.id}\` (${n!.role}) concisely in place.\nExcerpt: "${targetExcerpt}"\n\nUse \`${TREE_CHAT_READ_TOOL_NAME}\` if needed, then \`${TREE_CHAT_EDIT_TOOL_NAME}\` on \`${n!.id}\`. Do not post a new card or change its done state.`;
    case "card.refresh":
      return `[Tree Chat Action: Refresh] Update stale details in card \`${n!.id}\` (${n!.role}) in place to match latest Tree Chat decisions.\nExcerpt: "${targetExcerpt}"\n\nCheck \`${TREE_CHAT_OUTLINE_TOOL_NAME}\` / \`${TREE_CHAT_READ_TOOL_NAME}\`, then \`${TREE_CHAT_EDIT_TOOL_NAME}\` on \`${n!.id}\`. Do not post a new card or change its done state.`;
    case "card.consolidate_subtree": {
      const ids = input.subtreeIds ?? [n!.id];
      return `[Tree Chat Action: Consolidate Subtree] Consolidate subtree rooted at \`${n!.id}\` (${ids.length} visible cards: ${ids.map((id) => `\`${id}\``).join(", ")}) into one summary card.\nRoot excerpt: "${targetExcerpt}"\n\nRead via \`${TREE_CHAT_READ_TOOL_NAME}\` / \`${TREE_CHAT_OUTLINE_TOOL_NAME}\` and call \`${TREE_CHAT_CONSOLIDATE_TOOL_NAME}\` (\`rootNodeId: "${n!.id}"\`). Original cards stay stored losslessly underneath.`;
    }
    case "tree.check_gaps":
      return `[Tree Chat Action: Check Gaps & Conflicts] Inspect this Tree Chat (${input.visibleCardCount} visible cards) for gaps, open questions, or branch conflicts.\n\nCall \`${TREE_CHAT_OUTLINE_TOOL_NAME}\` first, read branches with \`${TREE_CHAT_READ_TOOL_NAME}\`, and report concrete findings via \`${TREE_CHAT_REPLY_TOOL_NAME}\` (or left chat).`;
    case "tree.organize":
      return `[Tree Chat Action: Organize Tree] Review and tidy this Tree Chat (${input.visibleCardCount} visible cards): refresh stale cards, remove duplicates, and consolidate settled subtrees.\n\nCall \`${TREE_CHAT_OUTLINE_TOOL_NAME}\` first, inspect via \`${TREE_CHAT_READ_TOOL_NAME}\`, and apply updates with \`${TREE_CHAT_EDIT_TOOL_NAME}\`, \`${TREE_CHAT_CONSOLIDATE_TOOL_NAME}\`, or \`${TREE_CHAT_DELETE_TOOL_NAME}\`.`;
  }
}
