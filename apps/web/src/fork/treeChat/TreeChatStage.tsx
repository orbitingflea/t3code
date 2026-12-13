import type { TreeChatReactionEmoji, TreeNodeId } from "@t3tools/contracts";
import { memo } from "react";

import {
  TreeChatCard,
  type TreeCardComposerMode,
  type TreeChatAssistantAvatarInfo,
} from "./TreeChatCard";
import { isTreeNodePinnedUnread } from "./treeChatUnread";
import type { TreeLayoutResult } from "./treeLayout";

interface StageDerivedMaps {
  readonly resolvedNodeIds: ReadonlySet<TreeNodeId>;
  readonly createdAtMsById: ReadonlyMap<TreeNodeId, number>;
}

const stageDerivedCache = new WeakMap<TreeLayoutResult, StageDerivedMaps>();

function getStageDerivedMaps(layout: TreeLayoutResult): StageDerivedMaps {
  const cached = stageDerivedCache.get(layout);
  if (cached !== undefined) return cached;

  const parentIdsWithChildren = new Set<TreeNodeId>();
  for (const placed of layout.nodes) {
    for (const parentId of placed.node.parents) {
      parentIdsWithChildren.add(parentId);
    }
  }
  const resolvedNodeIds = new Set<TreeNodeId>();
  const createdAtMsById = new Map<TreeNodeId, number>();
  for (const placed of layout.nodes) {
    if (
      !isTreeNodePinnedUnread(placed.node) &&
      (parentIdsWithChildren.has(placed.node.id) || placed.node.reactions.length > 0)
    ) {
      resolvedNodeIds.add(placed.node.id);
    }
    createdAtMsById.set(placed.node.id, Date.parse(placed.node.createdAt));
  }
  const derived: StageDerivedMaps = { resolvedNodeIds, createdAtMsById };
  stageDerivedCache.set(layout, derived);
  return derived;
}

const TreeChatEdges = memo(function TreeChatEdges(props: {
  readonly layout: TreeLayoutResult;
  readonly focusedNodeId: TreeNodeId | null;
  readonly hideResolved: boolean;
  readonly resolvedNodeIds: ReadonlySet<TreeNodeId>;
}) {
  const { layout, focusedNodeId, hideResolved, resolvedNodeIds } = props;
  const svgWidth = Math.max(1, layout.bounds.maxX + 200);
  const svgHeight = Math.max(1, layout.bounds.maxY + 200);

  return (
    <svg
      aria-hidden
      width={svgWidth}
      height={svgHeight}
      className="pointer-events-none absolute top-0 left-0 overflow-visible"
    >
      {layout.edges.map((edge) => {
        const active =
          focusedNodeId !== null && (edge.fromId === focusedNodeId || edge.toId === focusedNodeId);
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
  );
});

interface TreeChatStageContentProps {
  readonly layout: TreeLayoutResult;
  readonly latestCompactionMs: number | null;
  readonly focusedNodeId: TreeNodeId | null;
  readonly hideResolved: boolean;
  readonly spawnOrigins: ReadonlyMap<TreeNodeId, { readonly x: number; readonly y: number }>;
  readonly sessionUnseenIds: ReadonlySet<TreeNodeId>;
  readonly persistentUnseenIds: ReadonlySet<TreeNodeId>;
  readonly pinnedUnreadIds: ReadonlySet<TreeNodeId>;
  readonly composerByNodeId: Readonly<Record<string, TreeCardComposerMode>>;
  readonly draftByNodeId: Readonly<Record<string, string>>;
  readonly assistantAvatar: TreeChatAssistantAvatarInfo;
  readonly onFocus: (
    nodeId: TreeNodeId,
    options?: { readonly reveal?: "article" | "composer" | "none" },
  ) => void;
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

export const TreeChatStageContent = memo(function TreeChatStageContent(
  props: TreeChatStageContentProps,
) {
  const {
    layout,
    latestCompactionMs,
    focusedNodeId,
    hideResolved,
    spawnOrigins,
    sessionUnseenIds,
    persistentUnseenIds,
    pinnedUnreadIds,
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

  const { resolvedNodeIds, createdAtMsById } = getStageDerivedMaps(layout);

  return (
    <>
      <TreeChatEdges
        layout={layout}
        focusedNodeId={focusedNodeId}
        hideResolved={hideResolved}
        resolvedNodeIds={resolvedNodeIds}
      />

      {layout.nodes.map((placed) => {
        const nodeMs = createdAtMsById.get(placed.node.id) ?? Number.NaN;
        const compacted =
          latestCompactionMs !== null && Number.isFinite(nodeMs) && nodeMs < latestCompactionMs;
        const unseen =
          sessionUnseenIds.has(placed.node.id) ||
          persistentUnseenIds.has(placed.node.id) ||
          pinnedUnreadIds.has(placed.node.id);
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
});
