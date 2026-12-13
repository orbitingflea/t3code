import {
  TREE_CHAT_REACTION_EMOJIS,
  type TreeChatReaction,
  type TreeChatReactionEmoji,
  type TreeNodeId,
} from "@t3tools/contracts";
import { SmilePlus } from "lucide-react";

import { Button } from "../../components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../../components/ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";

interface ReactionGroup {
  readonly emoji: TreeChatReactionEmoji;
  readonly userReacted: boolean;
  readonly assistantReacted: boolean;
  readonly count: number;
}

function groupReactions(reactions: ReadonlyArray<TreeChatReaction>): ReadonlyArray<ReactionGroup> {
  const byEmoji = new Map<
    TreeChatReactionEmoji,
    { userReacted: boolean; assistantReacted: boolean }
  >();
  for (const reaction of reactions) {
    const existing = byEmoji.get(reaction.emoji);
    if (existing === undefined) {
      byEmoji.set(reaction.emoji, {
        userReacted: reaction.actor === "user",
        assistantReacted: reaction.actor === "assistant",
      });
    } else if (reaction.actor === "user") {
      existing.userReacted = true;
    } else {
      existing.assistantReacted = true;
    }
  }
  const groups: Array<ReactionGroup> = [];
  for (const [emoji, state] of byEmoji) {
    groups.push({
      emoji,
      userReacted: state.userReacted,
      assistantReacted: state.assistantReacted,
      count: (state.userReacted ? 1 : 0) + (state.assistantReacted ? 1 : 0),
    });
  }
  return groups;
}

function reactionTooltip(group: ReactionGroup): string {
  if (group.userReacted && group.assistantReacted) {
    return `You and Assistant reacted with ${group.emoji}`;
  }
  if (group.userReacted) {
    return `You reacted with ${group.emoji}`;
  }
  return `Assistant reacted with ${group.emoji}`;
}

export function TreeChatReactionBar(props: {
  readonly nodeId: TreeNodeId;
  readonly reactions: ReadonlyArray<TreeChatReaction>;
  readonly onToggleReaction: (
    nodeId: TreeNodeId,
    emoji: TreeChatReactionEmoji,
    active: boolean,
  ) => void;
}) {
  if (props.reactions.length === 0) return null;
  const groups = groupReactions(props.reactions);

  return (
    <div
      data-slot="tree-chat-reactions"
      className="mt-2 flex flex-wrap items-center gap-1"
      onPointerDown={(event) => event.stopPropagation()}
      onMouseUp={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      {groups.map((group) => {
        const label = reactionTooltip(group);
        return (
          <Tooltip key={group.emoji}>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  data-slot="tree-chat-reaction-pill"
                  data-emoji={group.emoji}
                  data-reacted={group.userReacted ? "true" : "false"}
                  aria-pressed={group.userReacted}
                  aria-label={label}
                  onPointerDown={(event) => event.stopPropagation()}
                  onMouseUp={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    props.onToggleReaction(props.nodeId, group.emoji, !group.userReacted);
                  }}
                  className={cn(
                    "inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border px-2 text-xs leading-none transition-colors select-none focus-visible:outline-2 focus-visible:outline-ring",
                    group.userReacted
                      ? "border-primary/45 bg-primary/14 text-foreground hover:bg-primary/20"
                      : "border-border/75 bg-muted/60 text-muted-foreground hover:border-border hover:bg-muted hover:text-foreground",
                  )}
                />
              }
            >
              <span aria-hidden="true" className="text-sm leading-none">
                {group.emoji}
              </span>
              {group.count > 1 ? (
                <span className="font-medium tabular-nums">{group.count}</span>
              ) : null}
            </TooltipTrigger>
            <TooltipPopup side="top">{label}</TooltipPopup>
          </Tooltip>
        );
      })}
    </div>
  );
}

export function TreeChatReactionPicker(props: {
  readonly nodeId: TreeNodeId;
  readonly reactions: ReadonlyArray<TreeChatReaction>;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onToggleReaction: (
    nodeId: TreeNodeId,
    emoji: TreeChatReactionEmoji,
    active: boolean,
  ) => void;
}) {
  const userEmojis = new Set(
    props.reactions
      .filter((reaction) => reaction.actor === "user")
      .map((reaction) => reaction.emoji),
  );

  return (
    <Popover open={props.open} onOpenChange={props.onOpenChange}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="sm"
            variant="ghost-muted"
            data-slot="tree-chat-react-trigger"
            aria-label="Add reaction"
            title="Add reaction"
            onPointerDown={(event) => event.stopPropagation()}
            onMouseUp={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
          />
        }
      >
        <SmilePlus className="size-3.5" />
        <span>React</span>
      </PopoverTrigger>
      <PopoverPopup
        padding="none"
        side="top"
        align="start"
        sideOffset={6}
        aria-label="Reaction picker"
        onPointerDown={(event) => event.stopPropagation()}
        onMouseUp={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
      >
        <div data-slot="tree-chat-reaction-picker" className="flex items-center gap-0.5 p-1">
          {TREE_CHAT_REACTION_EMOJIS.map((emoji) => {
            const active = userEmojis.has(emoji);
            return (
              <button
                key={emoji}
                type="button"
                data-slot="tree-chat-reaction-option"
                data-emoji={emoji}
                aria-pressed={active}
                aria-label={`React with ${emoji}`}
                onPointerDown={(event) => event.stopPropagation()}
                onMouseUp={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  props.onToggleReaction(props.nodeId, emoji, !active);
                  props.onOpenChange(false);
                }}
                className={cn(
                  "inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-base leading-none transition-colors select-none focus-visible:outline-2 focus-visible:outline-ring",
                  active
                    ? "bg-primary/16 ring-1 ring-primary/40 hover:bg-primary/22"
                    : "hover:bg-accent",
                )}
              >
                {emoji}
              </button>
            );
          })}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
