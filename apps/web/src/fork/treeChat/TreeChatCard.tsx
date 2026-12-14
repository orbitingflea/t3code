import type {
  ProviderDriverKind,
  TreeChatNode,
  TreeChatReactionEmoji,
  TreeNodeId,
} from "@t3tools/contracts";
import {
  BotIcon,
  ChevronDown,
  CornerDownRight,
  Pencil,
  SendHorizontal,
  UserRoundIcon,
  X,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  memo,
  type MouseEvent as ReactMouseEvent,
  type TransitionEvent as ReactTransitionEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { ProviderInstanceIcon } from "../../components/chat/ProviderInstanceIcon";
import { Button } from "../../components/ui/button";
import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import { TreeChatMarkdown } from "./TreeChatMarkdown";
import { TreeChatReactionBar, TreeChatReactionPicker } from "./TreeChatReactions";

const TREE_CARD_COLLAPSED_MAX_HEIGHT = 320;
const TREE_CARD_COLLAPSE_THRESHOLD = 360;
const TREE_CARD_EXPANDED_MAX_HEIGHT = 960;

// field-sizing: content ignores `rows`, so callers pair this with a min-h-[Nlh] floor;
// round(up, 6lh, 1px) avoids fractional-pixel 1px scrollbars at exactly 6 lines.
export const TREE_CHAT_COMPOSER_TEXTAREA_CLASS =
  "field-sizing-content block max-h-[round(up,6lh,1px)] w-full resize-none overflow-y-auto overscroll-contain touch-pan-y bg-transparent font-(family-name:--font-composer,var(--font-sans)) text-(length:--font-size-prompt,var(--text-sm)) leading-relaxed text-foreground outline-none wrap-anywhere placeholder:text-placeholder max-sm:pointer-coarse:text-(length:--font-size-prompt-touch)";

export type TreeCardComposerMode =
  | { readonly kind: "reply"; readonly quote: string | null }
  | { readonly kind: "edit" };

export interface TreeChatAssistantAvatarInfo {
  readonly driver?: ProviderDriverKind | undefined;
  readonly displayName?: string | undefined;
  readonly accentColor?: string | undefined;
  readonly iconUrl?: string | undefined;
}

export function isImeComposingKeyEvent(event: ReactKeyboardEvent): boolean {
  return (
    event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.key === "Process"
  );
}

export function isCoarsePointerDevice(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches
  );
}

function hasNonCollapsedSelectionInside(container: HTMLElement | null): boolean {
  if (!container) return false;
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return false;
  if (selection.toString().trim().length === 0) return false;
  const range = selection.getRangeAt(0);
  return (
    container.contains(range.commonAncestorContainer) ||
    (selection.anchorNode !== null && container.contains(selection.anchorNode))
  );
}

export interface TreeChatCardProps {
  readonly node: TreeChatNode;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly spawnOrigin?: { readonly x: number; readonly y: number } | undefined;
  readonly focused: boolean;
  readonly compacted: boolean;
  readonly unseen: boolean;
  readonly resolved: boolean;
  readonly dimResolved: boolean;
  readonly composer: TreeCardComposerMode | null;
  readonly draft: string;
  readonly assistantAvatar?: TreeChatAssistantAvatarInfo | undefined;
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

function TreeChatSpeakerAvatar(props: {
  readonly role: TreeChatNode["role"];
  readonly unseen: boolean;
  readonly assistantAvatar?: TreeChatAssistantAvatarInfo | undefined;
}) {
  const isUser = props.role === "user";
  const info = props.assistantAvatar;

  return (
    <span
      data-slot="tree-chat-card-avatar"
      data-speaker-role={props.role}
      aria-hidden="true"
      className={cn(
        "relative float-left mt-0.5 mr-2.5 inline-flex size-6 shrink-0 items-center justify-center rounded-full border",
        isUser
          ? "border-primary/30 bg-primary/12 text-foreground dark:border-foreground/20 dark:bg-foreground/10"
          : "border-border/80 bg-muted text-muted-foreground dark:bg-background/70",
      )}
    >
      {isUser ? (
        <UserRoundIcon className="size-3.5" />
      ) : info?.driver ? (
        <ProviderInstanceIcon
          driverKind={info.driver}
          displayName={info.displayName ?? info.driver}
          accentColor={info.accentColor}
          acpRegistryIconUrl={info.iconUrl}
          showBadge={false}
          size="compact"
          className="z-auto"
          iconClassName="size-3.5"
        />
      ) : (
        <BotIcon className="size-3.5" />
      )}
      {props.unseen ? (
        <span
          data-slot="tree-chat-card-unread"
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute -top-0.5 -right-0.5 size-2 rounded-full bg-success ring-2",
            isUser ? "ring-message" : "ring-card",
          )}
        />
      ) : null}
    </span>
  );
}

interface TreeChatInlineComposerProps {
  readonly nodeId: TreeNodeId;
  readonly nodeText: string;
  readonly focused: boolean;
  readonly composer: TreeCardComposerMode;
  readonly initialDraft: string;
  readonly onFocus: (
    nodeId: TreeNodeId,
    options?: { readonly reveal?: "article" | "composer" | "none" },
  ) => void;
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
}

function TreeChatInlineComposer(props: TreeChatInlineComposerProps) {
  const { nodeId, nodeText, focused, composer, initialDraft } = props;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [shouldAutoFocus] = useState(focused);
  const [draft, setDraft] = useState(initialDraft);
  const [submitting, setSubmitting] = useState(false);

  // Focus inline composer without letting the browser scroll the clipped canvas viewport.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the newly opened inline composer textarea with preventScroll so canvas coordinates stay intact
  useLayoutEffect(() => {
    if (!shouldAutoFocus) return;
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.focus({ preventScroll: true });
    if (composer.kind === "edit") {
      const length = textarea.value.length;
      textarea.setSelectionRange(length, length);
    }
  }, [composer.kind, shouldAutoFocus]);

  const closeComposerAndBlur = () => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && containerRef.current?.contains(active)) {
      const panel = containerRef.current.closest<HTMLElement>('[data-slot="tree-chat-panel"]');
      const focusSink = panel?.querySelector<HTMLElement>('[data-slot="tree-chat-focus-sink"]');
      if (focusSink) {
        focusSink.focus({ preventScroll: true });
      } else {
        active.blur();
      }
    }
    props.onCloseComposer(nodeId);
  };

  const handleSubmit = () => {
    const trimmed = draft.trim();
    if (trimmed.length === 0 || submitting) return;
    if (composer.kind === "edit") {
      if (trimmed === nodeText.trim()) {
        setDraft("");
        props.onDraftChange(nodeId, "");
        closeComposerAndBlur();
        return;
      }
      setSubmitting(true);
      void props
        .onSubmitEdit({
          nodeId,
          text: trimmed,
        })
        .then((succeeded) => {
          setSubmitting(false);
          if (succeeded) {
            setDraft("");
            props.onDraftChange(nodeId, "");
            closeComposerAndBlur();
          }
        });
      return;
    }
    setSubmitting(true);
    void props
      .onSubmitReply({
        parentIds: [nodeId],
        text: trimmed,
        quote: composer.quote,
      })
      .then((succeeded) => {
        setSubmitting(false);
        if (succeeded) {
          setDraft("");
          props.onDraftChange(nodeId, "");
          closeComposerAndBlur();
        }
      });
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposingKeyEvent(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeComposerAndBlur();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !isCoarsePointerDevice()) {
      event.preventDefault();
      handleSubmit();
    }
  };

  return (
    <div
      ref={containerRef}
      data-slot="tree-chat-inline-composer"
      className="absolute top-full right-0 left-0 z-20 mt-2 rounded-xl border border-border/80 bg-popover p-2.5 shadow-md select-text dark:border-white/15 dark:shadow-xl dark:shadow-black/65"
      onPointerDown={(event) => event.stopPropagation()}
      onMouseUp={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        if (
          !focused &&
          !(event.target instanceof Element && event.target.closest("button") !== null)
        ) {
          props.onFocus(nodeId, { reveal: "composer" });
        }
      }}
    >
      {composer.kind === "reply" && composer.quote !== null ? (
        <div className="mb-2 flex items-start justify-between gap-2 border-l-2 border-primary/40 pl-2.5 text-sm leading-snug text-muted-foreground">
          <span className="line-clamp-2 min-w-0 flex-1 [overflow-wrap:anywhere] [word-break:break-word]">
            {composer.quote}
          </span>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost-muted"
            aria-label="Clear quote"
            className="shrink-0"
            onClick={() => props.onClearQuote(nodeId)}
          >
            <X className="size-3.5" />
          </Button>
        </div>
      ) : null}
      <textarea
        ref={textareaRef}
        data-slot="tree-chat-composer-input"
        rows={2}
        value={draft}
        placeholder={composer.kind === "edit" ? "Edit message..." : "Reply..."}
        onFocus={() => {
          if (!focused) {
            props.onFocus(nodeId, { reveal: "composer" });
          }
        }}
        onChange={(event) => {
          const nextValue = event.target.value;
          setDraft(nextValue);
          props.onDraftChange(nodeId, nextValue);
        }}
        onKeyDown={handleKeyDown}
        className={cn(TREE_CHAT_COMPOSER_TEXTAREA_CLASS, "min-h-[2lh]")}
      />
      <div className="mt-1.5 flex items-center justify-end gap-1.5">
        <Button type="button" size="sm" variant="ghost-muted" onClick={closeComposerAndBlur}>
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          variant="default"
          data-slot="tree-chat-composer-submit"
          disabled={submitting || draft.trim().length === 0}
          onClick={handleSubmit}
        >
          <SendHorizontal className="size-3.5" />
          <span>{composer.kind === "edit" ? "Save edit" : "Send"}</span>
        </Button>
      </div>
    </div>
  );
}

export const TreeChatCard = memo(function TreeChatCard(props: TreeChatCardProps) {
  const { node, focused, composer, draft, onHeightChange } = props;
  const cardRef = useRef<HTMLDivElement | null>(null);
  const articleRef = useRef<HTMLElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const lastReportedHeightRef = useRef<number>(0);
  const lastOverflowsRef = useRef<boolean>(false);
  const lastExpandedScrollableRef = useRef<boolean>(false);
  const lastExpandedFadeBottomRef = useRef<boolean>(false);

  const [spawning, setSpawning] = useState(
    () =>
      props.spawnOrigin !== undefined &&
      !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  const [entering, setEntering] = useState(spawning);
  const [overflows, setOverflows] = useState(false);
  const [expandedScrollable, setExpandedScrollable] = useState(false);
  const [expandedFadeBottom, setExpandedFadeBottom] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);

  const showActions = focused || composer !== null;
  if (!showActions && pickerOpen) {
    setPickerOpen(false);
  }

  // Trigger a brief glide from parent coordinates to target slot for newly spawned cards only.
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

  // Clear entering flag if transitionend does not fire (e.g. prefers-reduced-motion) so the card drops its transform layer.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fallback timer to release the temporary entering transform after the 240ms glide
  useEffect(() => {
    if (!entering || spawning) return;
    const timer = window.setTimeout(() => {
      setEntering(false);
    }, 320);
    return () => window.clearTimeout(timer);
  }, [entering, spawning]);

  const contentSignature = `${props.width}\0${node.text}\0${node.quote ?? ""}\0${node.reactions.length}`;
  const prevSignatureRef = useRef(contentSignature);

  // Unhide a culled offscreen card when its width or content changes so ResizeObserver re-measures it.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- removes hidden="until-found" on content/width change so ResizeObserver updates layout height
  useLayoutEffect(() => {
    if (prevSignatureRef.current === contentSignature) return;
    prevSignatureRef.current = contentSignature;
    const cardEl = cardRef.current;
    if (cardEl?.hasAttribute("hidden")) {
      cardEl.removeAttribute("hidden");
    }
  }, [contentSignature]);

  // Measure unscaled world-space article height via shared observeResize so layout reflows cleanly
  // without shifting child cards when the anchored inline composer opens or closes.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to DOM size changes via observeResize to feed the top-down layout and detect overflow fade
  useLayoutEffect(() => {
    const articleEl = articleRef.current;
    const bodyEl = bodyRef.current;
    if (!articleEl) return;

    const report = () => {
      if (cardRef.current?.hasAttribute("hidden")) return;
      const measuredHeight = Math.ceil(articleEl.offsetHeight);
      if (measuredHeight > 0 && measuredHeight !== lastReportedHeightRef.current) {
        lastReportedHeightRef.current = measuredHeight;
        onHeightChange(node.id, measuredHeight);
      }
      if (bodyEl) {
        const nextOverflows = bodyEl.scrollHeight > TREE_CARD_COLLAPSE_THRESHOLD;
        if (nextOverflows !== lastOverflowsRef.current) {
          lastOverflowsRef.current = nextOverflows;
          setOverflows(nextOverflows);
        }
        if (focused) {
          const scrollable = bodyEl.scrollHeight > bodyEl.clientHeight + 2;
          const atBottom = bodyEl.scrollTop + bodyEl.clientHeight >= bodyEl.scrollHeight - 2;
          const nextFadeBottom = scrollable && !atBottom;
          if (scrollable !== lastExpandedScrollableRef.current) {
            lastExpandedScrollableRef.current = scrollable;
            setExpandedScrollable(scrollable);
          }
          if (nextFadeBottom !== lastExpandedFadeBottomRef.current) {
            lastExpandedFadeBottomRef.current = nextFadeBottom;
            setExpandedFadeBottom(nextFadeBottom);
          }
        } else {
          if (lastExpandedScrollableRef.current) {
            lastExpandedScrollableRef.current = false;
            setExpandedScrollable(false);
          }
          if (lastExpandedFadeBottomRef.current) {
            lastExpandedFadeBottomRef.current = false;
            setExpandedFadeBottom(false);
          }
        }
      }
    };

    const before = lastReportedHeightRef.current;
    report();
    const after = lastReportedHeightRef.current;
    const observed: Array<Element> = bodyEl ? [articleEl, bodyEl] : [articleEl];
    if (
      !bodyEl ||
      !before ||
      before === after ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      return observeResize(observed, report);
    }

    // Measure the destination once. On collapse, keep the body painted behind the shrinking clip.
    const timing = { duration: 190, easing: "cubic-bezier(0.22, 1, 0.36, 1)" };
    let hold: Animation | undefined;
    if (before > after) {
      const expanded = { height: `${bodyEl.offsetHeight + before - after}px`, maxHeight: "none" };
      hold = bodyEl.animate([expanded, expanded], timing);
    }
    const clip = articleEl.animate(
      {
        // Isolate the moving clip only for this animation, never all resting cards.
        transform: ["translateZ(0)", "translateZ(0)"],
        clipPath: [
          `inset(-2px -2px ${Math.max(0, after - before) - 2}px round 12px)`,
          `inset(-2px -2px ${Math.max(0, before - after) - 2}px round 12px)`,
        ],
      },
      timing,
    );
    const stop = observeResize(observed, () => {
      if (!hold || hold.playState === "finished") report();
    });
    return () => {
      stop();
      hold?.cancel();
      clip.cancel();
    };
  }, [node.id, focused, onHeightChange]);

  const handleBodyScroll = () => {
    const bodyEl = bodyRef.current;
    if (!bodyEl || !focused) return;
    const scrollable = bodyEl.scrollHeight > bodyEl.clientHeight + 2;
    const atBottom = bodyEl.scrollTop + bodyEl.clientHeight >= bodyEl.scrollHeight - 2;
    const nextFadeBottom = scrollable && !atBottom;
    if (scrollable !== lastExpandedScrollableRef.current) {
      lastExpandedScrollableRef.current = scrollable;
      setExpandedScrollable(scrollable);
    }
    if (nextFadeBottom !== lastExpandedFadeBottomRef.current) {
      lastExpandedFadeBottomRef.current = nextFadeBottom;
      setExpandedFadeBottom(nextFadeBottom);
    }
  };

  const handleCardMouseUp = (event: ReactMouseEvent) => {
    if (event.button !== 0) return;
    if (hasNonCollapsedSelectionInside(cardRef.current)) return;
    props.onFocus(node.id);
  };

  const handleCardClick = (event: ReactMouseEvent) => {
    event.stopPropagation();
    if (hasNonCollapsedSelectionInside(cardRef.current)) return;
    props.onFocus(node.id);
  };

  const handleTransitionEnd = (event: ReactTransitionEvent<HTMLDivElement>) => {
    if (
      entering &&
      !spawning &&
      event.target === cardRef.current &&
      event.propertyName === "transform"
    ) {
      setEntering(false);
    }
  };

  const isUser = node.role === "user";
  const enteringTransform = entering
    ? spawning && props.spawnOrigin
      ? `translate3d(${props.spawnOrigin.x - props.x}px, ${props.spawnOrigin.y - props.y}px, 0) scale(0.96)`
      : "translate3d(0, 0, 0)"
    : undefined;
  const clamped = !focused && overflows;
  const dimmed =
    props.dimResolved && props.resolved && !focused && composer === null && !pickerOpen;
  const showBottomFade = clamped || (focused && expandedFadeBottom);

  return (
    <div
      ref={cardRef}
      data-slot="tree-chat-card"
      data-node-id={node.id}
      data-node-role={node.role}
      data-focused={focused ? "true" : "false"}
      data-expanded={focused ? "true" : "false"}
      data-clamped={clamped ? "true" : "false"}
      data-compacted={props.compacted ? "true" : "false"}
      data-unseen={props.unseen ? "true" : "false"}
      data-resolved={props.resolved ? "true" : "false"}
      data-dimmed={dimmed ? "true" : "false"}
      data-entering={entering ? "true" : "false"}
      style={
        entering
          ? {
              width: `${props.width}px`,
              left: `${props.x}px`,
              top: `${props.y}px`,
              transform: enteringTransform,
              opacity: spawning ? 0 : 1,
            }
          : {
              width: `${props.width}px`,
              left: `${props.x}px`,
              top: `${props.y}px`,
            }
      }
      className={cn("absolute", focused ? "z-20" : composer !== null ? "z-10" : undefined)}
      onMouseUp={handleCardMouseUp}
      onClick={handleCardClick}
      onTransitionEnd={handleTransitionEnd}
    >
      <article
        ref={articleRef}
        className={cn(
          "group relative rounded-xl border px-3.5 py-3 shadow-sm transition-colors duration-150 [contain:layout_style_paint] dark:shadow-none",
          isUser
            ? "border-primary/25 bg-message text-message-foreground dark:border-foreground/15"
            : "border-border/80 bg-card text-card-foreground",
          focused && "ring-1 ring-ring/50",
          props.compacted && "border-dashed opacity-75",
        )}
      >
        <span className="sr-only">{isUser ? "You" : "Assistant"}</span>

        {node.quote ? (
          <blockquote
            data-slot="tree-chat-quote"
            className="mb-2 line-clamp-2 border-l-2 border-muted-foreground/35 pl-2.5 text-sm leading-snug text-muted-foreground [overflow-wrap:anywhere] [word-break:break-word]"
          >
            {node.quote}
          </blockquote>
        ) : null}

        <div className="relative">
          <div
            ref={bodyRef}
            data-slot="tree-chat-card-body"
            data-scrollable-y={focused && expandedScrollable ? "true" : "false"}
            onScroll={handleBodyScroll}
            style={
              clamped
                ? { maxHeight: `${TREE_CARD_COLLAPSED_MAX_HEIGHT}px` }
                : focused
                  ? { maxHeight: `${TREE_CARD_EXPANDED_MAX_HEIGHT}px` }
                  : undefined
            }
            className={cn(
              "relative flow-root min-h-7 min-w-0 pt-0.5 select-text",
              clamped ? "cursor-pointer" : "cursor-auto",
              clamped && "overflow-y-hidden",
              focused && expandedScrollable && "overflow-y-auto overscroll-contain touch-pan-y",
              !(focused && expandedScrollable) && "touch-none",
            )}
          >
            <TreeChatSpeakerAvatar
              role={node.role}
              unseen={props.unseen}
              assistantAvatar={props.assistantAvatar}
            />
            <TreeChatMarkdown text={node.text} role={node.role} />
          </div>
          {showBottomFade ? (
            <div
              data-slot="tree-chat-card-fade"
              aria-hidden="true"
              className={cn(
                "pointer-events-none absolute inset-x-0 bottom-0 bg-linear-to-t to-transparent",
                clamped ? "h-9" : "h-7",
                isUser ? "from-message via-message/80" : "from-card via-card/80",
              )}
            />
          ) : null}
        </div>

        {clamped ? (
          <div
            data-slot="tree-chat-card-expand-cue"
            aria-hidden="true"
            className="pointer-events-none -mt-0.5 flex justify-center text-muted-foreground"
          >
            <ChevronDown className="size-3.5" />
          </div>
        ) : focused && expandedFadeBottom ? (
          <div
            data-slot="tree-chat-card-scroll-cue"
            aria-hidden="true"
            className="pointer-events-none -mt-0.5 flex justify-center text-muted-foreground"
          >
            <ChevronDown className="size-3.5" />
          </div>
        ) : null}

        <TreeChatReactionBar
          nodeId={node.id}
          reactions={node.reactions}
          onToggleReaction={props.onToggleReaction}
        />

        {showActions ? (
          <div
            data-slot="tree-chat-card-actions"
            className="mt-2 flex items-center justify-start gap-1"
          >
            <Button
              type="button"
              size="sm"
              variant="ghost-muted"
              data-slot="tree-chat-reply-trigger"
              aria-label="Reply to message"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                props.onFocus(node.id);
                props.onOpenComposer(node.id, { kind: "reply", quote: null });
              }}
            >
              <CornerDownRight className="size-3.5" />
              <span>Reply</span>
            </Button>
            {isUser ? (
              <Button
                type="button"
                size="sm"
                variant="ghost-muted"
                data-slot="tree-chat-edit-trigger"
                aria-label="Edit message"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  props.onFocus(node.id);
                  props.onOpenComposer(node.id, { kind: "edit" });
                }}
              >
                <Pencil className="size-3.5" />
                <span>Edit</span>
              </Button>
            ) : null}
            <TreeChatReactionPicker
              nodeId={node.id}
              reactions={node.reactions}
              open={pickerOpen}
              onOpenChange={setPickerOpen}
              onToggleReaction={props.onToggleReaction}
            />
          </div>
        ) : null}
      </article>

      {composer !== null ? (
        <TreeChatInlineComposer
          key={composer.kind}
          nodeId={node.id}
          nodeText={node.text}
          focused={focused}
          composer={composer}
          initialDraft={draft}
          onFocus={props.onFocus}
          onClearQuote={props.onClearQuote}
          onDraftChange={props.onDraftChange}
          onCloseComposer={props.onCloseComposer}
          onSubmitReply={props.onSubmitReply}
          onSubmitEdit={props.onSubmitEdit}
        />
      ) : null}
    </div>
  );
});
