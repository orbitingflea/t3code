import type {
  TreeChatActionKind,
  TreeChatNode,
  TreeNodeId,
} from "@t3tools/contracts/fork/treeChat";
import {
  AlignLeft,
  CheckCheck,
  Circle,
  Copy,
  FoldVertical,
  ListTree,
  RefreshCw,
  ScanSearch,
  Trash2,
  UnfoldVertical,
} from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";

import { cn } from "../../lib/utils";

export type TreeChatContextMenuTarget =
  | {
      readonly kind: "card";
      readonly nodeId: TreeNodeId;
      readonly localX: number;
      readonly localY: number;
    }
  | { readonly kind: "canvas"; readonly localX: number; readonly localY: number };

export interface TreeChatContextMenuProps {
  readonly target: TreeChatContextMenuTarget | null;
  readonly node: TreeChatNode | null;
  readonly isConsolidated: boolean;
  readonly canConsolidateSubtree: boolean;
  readonly subtreeCount: number;
  readonly allSubtreeDone: boolean;
  readonly hasVisibleCards: boolean;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly onClose: () => void;
  readonly onDispatchAction: (action: TreeChatActionKind, nodeId?: TreeNodeId) => void;
  readonly onExpandConsolidated: (nodeId: TreeNodeId) => void;
  readonly onSetSubtreeDone: (nodeId: TreeNodeId, targetDone: boolean) => void;
  readonly onCopyText: (node: TreeChatNode) => void;
  readonly onDeleteUserNode: (nodeId: TreeNodeId) => void;
}

const ITEM_CLS =
  "flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-sm text-popover-foreground transition-colors outline-none hover:bg-muted focus-visible:bg-muted disabled:cursor-default disabled:opacity-45";
const ICON_CLS = "size-3.5 shrink-0 text-muted-foreground";

type Entry =
  | { readonly sep: true; readonly key: string }
  | {
      readonly sep?: false;
      readonly action: string;
      readonly label: string;
      readonly icon: ReactNode;
      readonly danger?: boolean;
      readonly disabled?: boolean;
      readonly run: () => void;
    };

export function TreeChatContextMenu(props: TreeChatContextMenuProps) {
  const { target, node, viewportWidth, viewportHeight, onClose } = props;
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState({ left: 0, top: 0 });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures rendered menu box to clamp coordinates inside the canvas viewport
  useLayoutEffect(() => {
    if (!target) return;
    const el = menuRef.current;
    const pad = 8;
    const left = Math.round(
      Math.min(
        Math.max(pad, viewportWidth - (el?.offsetWidth ?? 220) - pad),
        Math.max(pad, target.localX + 2),
      ),
    );
    const top = Math.round(
      Math.min(
        Math.max(pad, viewportHeight - (el?.offsetHeight ?? 200) - pad),
        Math.max(pad, target.localY + 2),
      ),
    );
    setCoords((p) => (p.left === left && p.top === top ? p : { left, top }));
  }, [target, viewportWidth, viewportHeight]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches owner-window dismissal listeners while the floating context menu is open
  useEffect(() => {
    if (!target) return;
    const ownerWindow = menuRef.current?.ownerDocument.defaultView ?? window;
    const onPointerDown = (e: PointerEvent) => {
      const targetNode = e.target;
      if (
        menuRef.current &&
        targetNode !== null &&
        typeof (targetNode as Node).nodeType === "number" &&
        menuRef.current.contains(targetNode as Node)
      ) {
        return;
      }
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    ownerWindow.addEventListener("pointerdown", onPointerDown, true);
    ownerWindow.addEventListener("keydown", onKeyDown, true);
    ownerWindow.addEventListener("blur", onClose);
    return () => {
      ownerWindow.removeEventListener("pointerdown", onPointerDown, true);
      ownerWindow.removeEventListener("keydown", onKeyDown, true);
      ownerWindow.removeEventListener("blur", onClose);
    };
  }, [target, onClose]);

  if (!target || (target.kind === "card" && !node)) return null;

  const doneLabel =
    props.subtreeCount > 1
      ? props.allSubtreeDone
        ? "Mark Subtree Undone"
        : "Mark Subtree Done"
      : props.allSubtreeDone
        ? "Mark Undone"
        : "Mark Done";

  const entries: ReadonlyArray<Entry> =
    target.kind === "card" && node
      ? [
          {
            action: "card.tldr",
            label: "TLDR",
            icon: <AlignLeft className={ICON_CLS} />,
            run: () => props.onDispatchAction("card.tldr", node.id),
          },
          {
            action: "card.refresh",
            label: "Refresh",
            icon: <RefreshCw className={ICON_CLS} />,
            run: () => props.onDispatchAction("card.refresh", node.id),
          },
          ...(props.isConsolidated
            ? [
                {
                  action: "card.expand_subtree",
                  label: "Expand Original Subtree",
                  icon: <UnfoldVertical className={ICON_CLS} />,
                  run: () => props.onExpandConsolidated(node.id),
                },
              ]
            : props.canConsolidateSubtree
              ? [
                  {
                    action: "card.consolidate_subtree",
                    label: "Consolidate Subtree",
                    icon: <FoldVertical className={ICON_CLS} />,
                    run: () => props.onDispatchAction("card.consolidate_subtree", node.id),
                  },
                ]
              : []),
          {
            action: "card.toggle_subtree_done",
            label: doneLabel,
            icon: props.allSubtreeDone ? (
              <Circle className={ICON_CLS} />
            ) : (
              <CheckCheck className={ICON_CLS} />
            ),
            run: () => props.onSetSubtreeDone(node.id, !props.allSubtreeDone),
          },
          { sep: true, key: "sep" },
          {
            action: "card.copy",
            label: "Copy",
            icon: <Copy className={ICON_CLS} />,
            run: () => props.onCopyText(node),
          },
          ...(node.role === "user"
            ? [
                {
                  action: "card.delete",
                  label: "Delete",
                  icon: <Trash2 className="size-3.5 shrink-0" />,
                  danger: true,
                  run: () => props.onDeleteUserNode(node.id),
                },
              ]
            : []),
        ]
      : [
          {
            action: "tree.check_gaps",
            label: "Check Gaps & Conflicts",
            icon: <ScanSearch className={ICON_CLS} />,
            disabled: !props.hasVisibleCards,
            run: () => props.onDispatchAction("tree.check_gaps"),
          },
          {
            action: "tree.organize",
            label: "Organize Tree",
            icon: <ListTree className={ICON_CLS} />,
            disabled: !props.hasVisibleCards,
            run: () => props.onDispatchAction("tree.organize"),
          },
        ];

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label={target.kind === "card" ? "Card actions" : "Canvas actions"}
      data-slot="tree-chat-context-menu"
      data-menu-kind={target.kind}
      data-target-node-id={target.kind === "card" ? target.nodeId : undefined}
      style={{ left: `${coords.left}px`, top: `${coords.top}px` }}
      className="absolute z-40 min-w-54 max-w-[calc(100%-16px)] rounded-xl border border-border/80 bg-popover p-1 shadow-lg select-none dark:border-white/15 dark:shadow-xl dark:shadow-black/70"
      onPointerDown={(e) => e.stopPropagation()}
      onMouseUp={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {entries.map((entry) =>
        entry.sep ? (
          <div key={entry.key} role="separator" className="my-1 h-px bg-border/70" />
        ) : (
          <button
            key={entry.action}
            type="button"
            role="menuitem"
            data-slot="tree-chat-menu-item"
            data-menu-action={entry.action}
            disabled={entry.disabled}
            className={cn(ITEM_CLS, entry.danger && "text-destructive hover:bg-destructive/10")}
            onClick={() => {
              onClose();
              entry.run();
            }}
          >
            {entry.icon}
            <span>{entry.label}</span>
          </button>
        ),
      )}
    </div>
  );
}
