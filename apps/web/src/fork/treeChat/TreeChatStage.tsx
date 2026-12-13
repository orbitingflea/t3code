import type { TreeChatReactionEmoji, TreeNodeId } from "@t3tools/contracts";

import {
  TreeChatCard,
  type TreeCardComposerMode,
  type TreeChatAssistantAvatarInfo,
} from "./TreeChatCard";
import type { TreeLayoutResult } from "./treeLayout";

interface TreeChatStageContentProps {
  readonly layout: TreeLayoutResult;
  readonly latestCompactionMs: number | null;
  readonly focusedNodeId: TreeNodeId | null;
  readonly hideResolved: boolean;
  readonly spawnOrigins: ReadonlyMap<TreeNodeId, { readonly x: number; readonly y: number }>;
  readonly sessionUnseenIds: ReadonlySet<TreeNodeId>;
  readonly persistentUnseenIds: ReadonlySet<TreeNodeId>;
  readonly composerByNodeId: Readonly<Record<string, TreeCardComposerMode>>;
  readonly draftByNodeId: Readonly<Record<string, string>>;
  readonly assistantAvatar: TreeChatAssistantAvatarInfo;
  readonly onFocus: (nodeId: TreeNodeId) => void;
  readonly onOpenComposer: (nodeId: TreeNodeId, mode: TreeCardComposerMode) => void;
  readonly onClearQuote: (nodeId: TreeNodeId) => void;
  readonly onDraftChange: (nodeId: TreeNodeId, draft: string) => void;
  readonly onCloseComposer: (nodeId: TreeNodeId) => void;
  readonly onSubmitReply: (input: {
    readonly parentIds: ReadonlyArray<TreeNodeId>;
    readonly text: string;
    readonly quote: string | null;
  }) => Promise<boolean>;
  readonly onSubmitEdit: (input: {
    readonly nodeId: TreeNodeId;
    readonly text: string;
  }) => Promise<boolean>;
  readonly onToggleReaction: (
    nodeId: TreeNodeId,
    emoji: TreeChatReactionEmoji,
    active: boolean,
  ) => void;
  readonly onHeightChange: (nodeId: TreeNodeId, height: number) => void;
}

export function TreeChatStageContent(props: TreeChatStageContentProps) {
  const {
    layout,
    latestCompactionMs,
    focusedNodeId,
    hideResolved,
    spawnOrigins,
    sessionUnseenIds,
    persistentUnseenIds,
    composerByNodeId,
    draftByNodeId,
    assistantAvatar,
    onFocus,
    onOpenComposer,
    onClearQuote,
    onDraftChange,
    onCloseComposer,
    onSubmitReply,
    onSubmitEdit,
    onToggleReaction,
    onHeightChange,
  } = props;

  const svgWidth = Math.max(1, layout.bounds.maxX + 200);
  const svgHeight = Math.max(1, layout.bounds.maxY + 200);

  const parentIdsWithChildren = new Set<TreeNodeId>();
  for (const placed of layout.nodes) {
    for (const parentId of placed.node.parents) {
      parentIdsWithChildren.add(parentId);
    }
  }
  const resolvedNodeIds = new Set<TreeNodeId>();
  for (const placed of layout.nodes) {
    if (parentIdsWithChildren.has(placed.node.id) || placed.node.reactions.length > 0) {
      resolvedNodeIds.add(placed.node.id);
    }
  }

  return (
    <>
      <svg
        aria-hidden
        width={svgWidth}
        height={svgHeight}
        className="pointer-events-none absolute top-0 left-0 overflow-visible"
      >
        {layout.edges.map((edge) => {
          const active =
            focusedNodeId !== null &&
            (edge.fromId === focusedNodeId || edge.toId === focusedNodeId);
          const dimmed = hideResolved && !active && resolvedNodeIds.has(edge.toId);
          return (
            <path
              key={edge.id}
              data-slot="tree-chat-edge"
              data-dimmed={dimmed ? "true" : "false"}
              d={edge.path}
              fill="none"
              stroke="currentColor"
              strokeWidth={active ? 2 : 1.5}
              strokeOpacity={active ? 0.65 : dimmed ? 0.12 : 0.34}
              vectorEffect="non-scaling-stroke"
            />
          );
        })}
      </svg>

      {layout.nodes.map((placed) => {
        const nodeMs = Date.parse(placed.node.createdAt);
        const compacted =
          latestCompactionMs !== null && Number.isFinite(nodeMs) && nodeMs < latestCompactionMs;
        const unseen =
          sessionUnseenIds.has(placed.node.id) || persistentUnseenIds.has(placed.node.id);
        return (
          <TreeChatCard
            key={placed.node.id}
            node={placed.node}
            x={placed.x}
            y={placed.y}
            width={placed.width}
            spawnOrigin={spawnOrigins.get(placed.node.id)}
            focused={focusedNodeId === placed.node.id}
            compacted={compacted}
            unseen={unseen}
            resolved={resolvedNodeIds.has(placed.node.id)}
            dimResolved={hideResolved}
            composer={composerByNodeId[placed.node.id] ?? null}
            draft={draftByNodeId[placed.node.id] ?? ""}
            assistantAvatar={assistantAvatar}
            onFocus={onFocus}
            onOpenComposer={onOpenComposer}
            onClearQuote={onClearQuote}
            onDraftChange={onDraftChange}
            onCloseComposer={onCloseComposer}
            onSubmitReply={onSubmitReply}
            onSubmitEdit={onSubmitEdit}
            onToggleReaction={onToggleReaction}
            onHeightChange={onHeightChange}
          />
        );
      })}
    </>
  );
}
