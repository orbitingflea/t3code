import type { TreeChatNode, TreeNodeId } from "@t3tools/contracts";
import { CornerDownRight, Pencil, SendHorizontal, X } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import { TreeChatMarkdown } from "./TreeChatMarkdown";

const TREE_CARD_COLLAPSED_MAX_HEIGHT = 180;

export type TreeCardComposerMode =
  | { readonly kind: "reply"; readonly quote: string | null }
  | { readonly kind: "edit" };

export interface TreeChatCardProps {
  readonly node: TreeChatNode;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly spawnOrigin?: { readonly x: number; readonly y: number } | undefined;
  readonly focused: boolean;
  readonly compacted: boolean;
  readonly unseen: boolean;
  readonly composer: TreeCardComposerMode | null;
  readonly onFocus: (nodeId: TreeNodeId) => void;
  readonly onOpenComposer: (nodeId: TreeNodeId, mode: TreeCardComposerMode) => void;
  readonly onCloseComposer: (nodeId: TreeNodeId) => void;
  readonly onSubmitReply: (input: {
    readonly parentIds: ReadonlyArray<TreeNodeId>;
    readonly text: string;
    readonly quote: string | null;
    readonly editedFromId: TreeNodeId | null;
  }) => void;
  readonly onHeightChange: (nodeId: TreeNodeId, height: number) => void;
}

interface SelectionQuote {
  readonly text: string;
  readonly top: number;
  readonly left: number;
}

export function TreeChatCard(props: TreeChatCardProps) {
  const { node, focused, composer, onHeightChange } = props;
  const cardRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  const [spawning, setSpawning] = useState(props.spawnOrigin !== undefined);
  const [overflows, setOverflows] = useState(false);
  const [selectionQuote, setSelectionQuote] = useState<SelectionQuote | null>(null);
  const [draft, setDraft] = useState(() => (composer?.kind === "edit" ? node.text : ""));
  const [composerKey, setComposerKey] = useState(() =>
    composer === null
      ? "closed"
      : `${composer.kind}:${composer.kind === "reply" ? (composer.quote ?? "") : ""}`,
  );

  // Sync draft when composer mode changes (e.g. reply -> edit or new quote attached).
  const nextComposerKey =
    composer === null
      ? "closed"
      : `${composer.kind}:${composer.kind === "reply" ? (composer.quote ?? "") : ""}`;
  if (nextComposerKey !== composerKey) {
    setComposerKey(nextComposerKey);
    if (composer === null) {
      setDraft("");
    } else if (composer.kind === "edit") {
      setDraft(node.text);
    } else {
      setDraft("");
    }
  }

  // Trigger a single-frame glide from parent coordinates to target slot for newly spawned cards.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- one-shot animation frame to transition newly spawned cards from parent origin into computed layout slot
  useEffect(() => {
    if (!spawning) return;
    let frameB = 0;
    const frameA = requestAnimationFrame(() => {
      frameB = requestAnimationFrame(() => {
        setSpawning(false);
      });
    });
    return () => {
      cancelAnimationFrame(frameA);
      if (frameB !== 0) cancelAnimationFrame(frameB);
    };
  }, [spawning]);

  // Measure unscaled world-space card height via shared observeResize so layout reflows cleanly.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to DOM size changes via observeResize to feed the top-down layout and detect overflow fade
  useLayoutEffect(() => {
    const cardEl = cardRef.current;
    const bodyEl = bodyRef.current;
    if (!cardEl) return;

    const report = () => {
      const measuredHeight = Math.ceil(cardEl.offsetHeight);
      if (measuredHeight > 0) {
        onHeightChange(node.id, measuredHeight);
      }
      if (bodyEl) {
        setOverflows(bodyEl.scrollHeight > TREE_CARD_COLLAPSED_MAX_HEIGHT + 2);
      }
    };

    report();
    const observed: Array<Element> = bodyEl ? [cardEl, bodyEl] : [cardEl];
    return observeResize(observed, report);
  }, [node.id, onHeightChange]);

  // Clear floating quote pill when card loses focus.
  if (!focused && selectionQuote !== null) {
    setSelectionQuote(null);
  }

  const readSelectionQuote = () => {
    const bodyEl = bodyRef.current;
    const cardEl = cardRef.current;
    if (!bodyEl || !cardEl) return;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      setSelectionQuote(null);
      return;
    }
    const text = selection.toString().trim();
    if (text.length === 0) {
      setSelectionQuote(null);
      return;
    }
    const range = selection.getRangeAt(0);
    if (!bodyEl.contains(range.commonAncestorContainer)) {
      setSelectionQuote(null);
      return;
    }
    const rangeRect = range.getBoundingClientRect();
    const cardRect = cardEl.getBoundingClientRect();
    const scaleX = cardEl.offsetWidth > 0 ? cardRect.width / cardEl.offsetWidth : 1;
    const scaleY = cardEl.offsetHeight > 0 ? cardRect.height / cardEl.offsetHeight : 1;
    const top = Math.max(8, (rangeRect.top - cardRect.top) / scaleY - 34);
    const left = Math.max(
      12,
      Math.min(
        props.width - 130,
        (rangeRect.left - cardRect.left + rangeRect.width / 2) / scaleX - 52,
      ),
    );
    setSelectionQuote({ text, top, left });
  };

  const handleCardMouseUp = (event: ReactMouseEvent) => {
    event.stopPropagation();
    props.onFocus(node.id);
    readSelectionQuote();
  };

  const handleCardClick = (event: ReactMouseEvent) => {
    event.stopPropagation();
    props.onFocus(node.id);
  };

  const handleSubmit = () => {
    const trimmed = draft.trim();
    if (trimmed.length === 0 || composer === null) return;
    const parentIds = composer.kind === "edit" ? node.parents : [node.id];
    const quote = composer.kind === "reply" ? composer.quote : null;
    const editedFromId = composer.kind === "edit" ? node.id : null;
    setDraft("");
    setSelectionQuote(null);
    props.onSubmitReply({
      parentIds,
      text: trimmed,
      quote,
      editedFromId,
    });
    props.onCloseComposer(node.id);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      props.onCloseComposer(node.id);
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      handleSubmit();
    }
  };

  const isUser = node.role === "user";
  const renderX = spawning && props.spawnOrigin ? props.spawnOrigin.x : props.x;
  const renderY = spawning && props.spawnOrigin ? props.spawnOrigin.y : props.y;
  const clamped = !focused && overflows;

  return (
    <div
      ref={cardRef}
      data-slot="tree-chat-card"
      data-node-id={node.id}
      data-node-role={node.role}
      data-focused={focused ? "true" : "false"}
      data-expanded={focused ? "true" : "false"}
      data-compacted={props.compacted ? "true" : "false"}
      data-unseen={props.unseen ? "true" : "false"}
      style={{
        width: `${props.width}px`,
        transform: `translate3d(${renderX}px, ${renderY}px, 0)${spawning ? " scale(0.96)" : ""}`,
        opacity: spawning ? 0 : 1,
      }}
      className={cn("absolute top-0 left-0 select-text", focused && "z-10")}
      onPointerDown={(event) => event.stopPropagation()}
      onMouseUp={handleCardMouseUp}
      onClick={handleCardClick}
    >
      <article
        className={cn(
          "group relative rounded-xl border px-3.5 py-3 shadow-xs transition-colors duration-200",
          isUser
            ? "border-primary/25 bg-primary/[0.055] dark:border-primary/30 dark:bg-primary/[0.09]"
            : "border-border/75 bg-card",
          focused && "ring-1 ring-ring/45",
          props.compacted && "border-dashed opacity-75",
        )}
      >
        {props.unseen ? (
          <span
            data-slot="tree-chat-card-unread"
            aria-hidden
            className="pointer-events-none absolute top-2.5 right-2.5 size-2 rounded-full bg-success"
          />
        ) : null}

        {node.quote ? (
          <blockquote
            data-slot="tree-chat-quote"
            className="mb-2 line-clamp-2 border-l-2 border-muted-foreground/35 pl-2 text-2xs leading-snug text-muted-foreground"
          >
            {node.quote}
          </blockquote>
        ) : null}

        <div
          ref={bodyRef}
          data-slot="tree-chat-card-body"
          style={clamped ? { maxHeight: `${TREE_CARD_COLLAPSED_MAX_HEIGHT}px` } : undefined}
          className={cn("relative min-w-0", clamped && "overflow-hidden")}
        >
          <TreeChatMarkdown text={node.text} />
          {clamped ? (
            <div
              aria-hidden
              className={cn(
                "pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t to-transparent",
                isUser ? "from-background/90" : "from-card",
              )}
            />
          ) : null}
        </div>

        <div
          className={cn(
            "mt-2 flex items-center justify-end gap-1 transition-opacity duration-150",
            focused ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus-within:opacity-100",
          )}
        >
          <button
            type="button"
            data-slot="tree-chat-reply-trigger"
            aria-label="Reply to card"
            className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-2xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            onClick={(event) => {
              event.stopPropagation();
              props.onFocus(node.id);
              props.onOpenComposer(node.id, { kind: "reply", quote: null });
            }}
          >
            <CornerDownRight className="size-3" />
            <span>Reply</span>
          </button>
          {isUser ? (
            <button
              type="button"
              data-slot="tree-chat-edit-trigger"
              aria-label="Edit card as sibling"
              className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-2xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              onClick={(event) => {
                event.stopPropagation();
                props.onFocus(node.id);
                props.onOpenComposer(node.id, { kind: "edit" });
              }}
            >
              <Pencil className="size-3" />
              <span>Edit</span>
            </button>
          ) : null}
        </div>

        {selectionQuote !== null ? (
          <button
            type="button"
            data-slot="tree-chat-quote-action"
            style={{ top: `${selectionQuote.top}px`, left: `${selectionQuote.left}px` }}
            className="absolute z-20 inline-flex h-7 items-center gap-1 rounded-md border border-border bg-popover px-2 text-xs text-popover-foreground shadow-md transition-colors hover:bg-accent"
            onMouseDown={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
            onClick={(event) => {
              event.stopPropagation();
              const quote = selectionQuote.text;
              setSelectionQuote(null);
              window.getSelection()?.removeAllRanges();
              props.onOpenComposer(node.id, { kind: "reply", quote });
            }}
          >
            <CornerDownRight className="size-3" />
            <span>Reply to quote</span>
          </button>
        ) : null}
      </article>

      {composer !== null ? (
        <div
          data-slot="tree-chat-inline-composer"
          className="mt-2 rounded-xl border border-border bg-popover p-2.5 shadow-sm"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        >
          {composer.kind === "reply" && composer.quote !== null ? (
            <div className="mb-2 flex items-start justify-between gap-2 border-l-2 border-primary/40 pl-2 text-2xs text-muted-foreground">
              <span className="line-clamp-2">{composer.quote}</span>
              <button
                type="button"
                aria-label="Clear quote"
                className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                onClick={() => props.onOpenComposer(node.id, { kind: "reply", quote: null })}
              >
                <X className="size-3" />
              </button>
            </div>
          ) : null}
          <textarea
            key={composerKey}
            autoFocus
            data-slot="tree-chat-composer-input"
            rows={2}
            value={draft}
            placeholder={composer.kind === "edit" ? "Edit as new sibling..." : "Reply..."}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={handleKeyDown}
            className="w-full resize-none bg-transparent text-xs leading-relaxed text-foreground outline-none placeholder:text-muted-foreground/70"
          />
          <div className="mt-1.5 flex items-center justify-end gap-1.5">
            <button
              type="button"
              className="inline-flex h-6 items-center rounded-md px-2 text-2xs text-muted-foreground hover:bg-accent hover:text-foreground"
              onClick={() => props.onCloseComposer(node.id)}
            >
              Cancel
            </button>
            <button
              type="button"
              data-slot="tree-chat-composer-submit"
              disabled={draft.trim().length === 0}
              className="inline-flex h-6 items-center gap-1 rounded-md bg-primary px-2 text-2xs font-medium text-primary-foreground transition-opacity disabled:opacity-40"
              onClick={handleSubmit}
            >
              <SendHorizontal className="size-3" />
              <span>{composer.kind === "edit" ? "Save sibling" : "Send"}</span>
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
