import {
  getTreeNodeConsolidatedFromIds,
  type ProviderDriverKind,
  type ScopedThreadRef,
  type TreeChatDoneOverride,
  type TreeChatNode,
  type TreeChatReactionEmoji,
  type TreeChatVoiceAttachment,
  type TreeNodeId,
} from "@t3tools/contracts";
import {
  treeChatVoiceMessageId,
  treeVoiceToFileAttachment,
} from "@t3tools/shared/fork/voiceTranscription";
import {
  BotIcon,
  CheckCircle2,
  Circle,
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
import { VoiceTranscriptSegment } from "../voiceTranscription/ChatVoiceMessageBody";
import { retryChatVoiceTranscription } from "../voiceTranscription/chatVoiceTranscriptionState";
import { TreeChatMarkdown } from "./TreeChatMarkdown";
import { TreeChatReactionBar, TreeChatReactionPicker } from "./TreeChatReactions";
import { TreeChatVoiceComposerControl } from "./TreeChatVoiceComposerControl";
import {
  computeNextManualDoneOverride,
  formatDoneToggleLabel,
  type TreeChatNodeDoneState,
} from "./treeChatDone";
import { partitionTreeChatMarkdown } from "./treeChatRichBlocks";

// Landscape resting card geometry (~1.68:1 at 420px wide, between sqrt(2):1 and golden ratio).
const TREE_CARD_COLLAPSED_MAX_HEIGHT = 224;
const TREE_CARD_COLLAPSE_THRESHOLD = 256;
// Visual (chart/diagram/image) cards compress lead prose to ~2-3 lines while leaving figures uncropped.
const TREE_CARD_VISUAL_LEAD_MAX_HEIGHT = 70;
const TREE_CARD_VISUAL_LEAD_THRESHOLD = 86;
const TREE_CARD_VISUAL_TAIL_MAX_HEIGHT = 52;
const TREE_CARD_VISUAL_TAIL_THRESHOLD = 66;
// Long code-diff cards fold diff lines at ~5-6 lines when collapsed and expand fully on focus.
const TREE_CARD_DIFF_COLLAPSE_THRESHOLD = 128;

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
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly cwd?: string | undefined;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly spawnOrigin?: { readonly x: number; readonly y: number } | undefined;
  readonly focused: boolean;
  readonly compacted: boolean;
  readonly unseen: boolean;
  readonly doneState: TreeChatNodeDoneState;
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
    readonly voice?: TreeChatVoiceAttachment | undefined;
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
  readonly onToggleDone: (nodeId: TreeNodeId, doneOverride: TreeChatDoneOverride | null) => void;
  readonly onHeightChange: (nodeId: TreeNodeId, height: number) => void;
}

function TreeChatSpeakerAvatar(props: {
  readonly role: TreeChatNode["role"];
  readonly unseen: boolean;
  readonly done: boolean;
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
      ) : !props.done ? (
        <span
          data-slot="tree-chat-card-undone"
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute -top-0.5 -right-0.5 size-1.5 rounded-full border border-success/80 ring-1",
            isUser ? "bg-message ring-message" : "bg-card ring-card",
          )}
        />
      ) : null}
    </span>
  );
}

interface TreeChatInlineComposerProps {
  readonly nodeId: TreeNodeId;
  readonly nodeText: string;
  readonly threadRef?: ScopedThreadRef | undefined;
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
    readonly voice?: TreeChatVoiceAttachment | undefined;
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

  const handleSubmit = async (voice?: TreeChatVoiceAttachment): Promise<boolean> => {
    const trimmed = draft.trim();
    if ((trimmed.length === 0 && voice === undefined) || submitting) return false;
    if (composer.kind === "edit") {
      if (trimmed === nodeText.trim()) {
        setDraft("");
        props.onDraftChange(nodeId, "");
        closeComposerAndBlur();
        return true;
      }
      setSubmitting(true);
      const succeeded = await props.onSubmitEdit({ nodeId, text: trimmed });
      setSubmitting(false);
      if (succeeded) {
        setDraft("");
        props.onDraftChange(nodeId, "");
        closeComposerAndBlur();
      }
      return succeeded;
    }
    setSubmitting(true);
    const succeeded = await props.onSubmitReply({
      parentIds: [nodeId],
      text: trimmed,
      quote: composer.quote,
      ...(voice === undefined ? {} : { voice }),
    });
    setSubmitting(false);
    if (succeeded) {
      setDraft("");
      props.onDraftChange(nodeId, "");
      closeComposerAndBlur();
    }
    return succeeded;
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
      void handleSubmit();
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
      <div className="mt-1.5 flex items-center justify-between gap-1.5">
        {composer.kind === "reply" && props.threadRef !== undefined ? (
          <TreeChatVoiceComposerControl
            environmentId={props.threadRef.environmentId}
            ownerKey={`tree-chat-reply:${props.threadRef.threadId}:${nodeId}`}
            text={draft}
            textareaRef={textareaRef}
            onTextChange={(nextValue) => {
              setDraft(nextValue);
              props.onDraftChange(nodeId, nextValue);
            }}
            onSubmitVoice={handleSubmit}
            disabled={submitting}
          />
        ) : (
          <span />
        )}
        <div className="flex items-center gap-1.5">
          <Button type="button" size="sm" variant="ghost-muted" onClick={closeComposerAndBlur}>
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            variant="default"
            data-slot="tree-chat-composer-submit"
            disabled={submitting || draft.trim().length === 0}
            onClick={() => void handleSubmit()}
          >
            <SendHorizontal className="size-3.5" />
            <span>{composer.kind === "edit" ? "Save edit" : "Send"}</span>
          </Button>
        </div>
      </div>
    </div>
  );
}

export const TreeChatCard = memo(function TreeChatCard(props: TreeChatCardProps) {
  const { node, focused, doneState, composer, draft, onHeightChange } = props;
  const cardRef = useRef<HTMLDivElement | null>(null);
  const articleRef = useRef<HTMLElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const lastReportedHeightRef = useRef<number>(0);
  const lastOverflowsRef = useRef<boolean>(false);

  const [spawning, setSpawning] = useState(
    () =>
      props.spawnOrigin !== undefined &&
      !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  const [entering, setEntering] = useState(spawning);
  const [overflows, setOverflows] = useState(false);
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

  const contentSignature = `${props.width}\0${node.text}\0${node.quote ?? ""}\0${node.reactions.length}\0${node.voice?.status ?? ""}\0${node.voice?.transcript ?? ""}`;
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

  const { richKind, segments } = partitionTreeChatMarkdown(node.text);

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
        let nextOverflows = false;
        if (richKind === "visual") {
          const proseSegments = bodyEl.querySelectorAll<HTMLElement>(
            '[data-slot="tree-chat-prose-segment"]',
          );
          for (const segmentEl of proseSegments) {
            const threshold =
              segmentEl.dataset.prosePosition === "lead"
                ? TREE_CARD_VISUAL_LEAD_THRESHOLD
                : TREE_CARD_VISUAL_TAIL_THRESHOLD;
            const segOverflows = segmentEl.scrollHeight > threshold;
            segmentEl.dataset.overflows = segOverflows ? "true" : "false";
            if (segOverflows) nextOverflows = true;
          }
          const diffWraps = bodyEl.querySelectorAll<HTMLElement>(
            '[data-slot="tree-chat-diff-wrap"]',
          );
          for (const diffWrap of diffWraps) {
            if (diffWrap.scrollHeight > TREE_CARD_DIFF_COLLAPSE_THRESHOLD) {
              nextOverflows = true;
            }
          }
        } else if (richKind === "code-diff") {
          const diffWraps = bodyEl.querySelectorAll<HTMLElement>(
            '[data-slot="tree-chat-diff-wrap"]',
          );
          let diffOverflows = false;
          for (const diffWrap of diffWraps) {
            if (diffWrap.scrollHeight > TREE_CARD_DIFF_COLLAPSE_THRESHOLD) {
              diffOverflows = true;
            }
          }
          nextOverflows = bodyEl.scrollHeight > TREE_CARD_COLLAPSE_THRESHOLD || diffOverflows;
        } else {
          nextOverflows = bodyEl.scrollHeight > TREE_CARD_COLLAPSE_THRESHOLD;
        }
        if (nextOverflows !== lastOverflowsRef.current) {
          lastOverflowsRef.current = nextOverflows;
          setOverflows(nextOverflows);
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
    if (before > after && richKind !== "visual") {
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
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- focused toggles collapsed/expanded height so we re-measure synchronously to animate clip-path
  }, [node.id, focused, richKind, onHeightChange]);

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

  const handleRichQuote = (quoteText: string) => {
    props.onOpenComposer(node.id, { kind: "reply", quote: quoteText });
  };

  const isUser = node.role === "user";
  const consolidatedCount = getTreeNodeConsolidatedFromIds(node).length;
  const enteringTransform = entering
    ? spawning && props.spawnOrigin
      ? `translate3d(${props.spawnOrigin.x - props.x}px, ${props.spawnOrigin.y - props.y}px, 0) scale(0.96)`
      : "translate3d(0, 0, 0)"
    : undefined;
  const clamped = !focused && overflows;
  const clampWholeBody = clamped && richKind !== "visual";
  const dimmed =
    props.dimResolved && props.resolved && !focused && composer === null && !pickerOpen;
  const doneLabel = formatDoneToggleLabel(doneState);

  return (
    <div
      ref={cardRef}
      data-slot="tree-chat-card"
      data-node-id={node.id}
      data-node-role={node.role}
      data-rich-kind={richKind}
      data-consolidated={consolidatedCount > 0 ? "true" : "false"}
      data-consolidated-count={consolidatedCount > 0 ? consolidatedCount : undefined}
      data-focused={focused ? "true" : "false"}
      data-expanded={focused ? "true" : "false"}
      data-clamped={clamped ? "true" : "false"}
      data-compacted={props.compacted ? "true" : "false"}
      data-unseen={props.unseen ? "true" : "false"}
      data-done={doneState.done ? "true" : "false"}
      data-done-override={doneState.manualOverride ?? "auto"}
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
            data-scrollable-y="false"
            style={
              clampWholeBody ? { maxHeight: `${TREE_CARD_COLLAPSED_MAX_HEIGHT}px` } : undefined
            }
            className={cn(
              "relative flow-root min-h-7 min-w-0 pt-0.5 touch-none select-text",
              clampWholeBody ? "cursor-pointer overflow-y-hidden" : "cursor-auto",
            )}
          >
            {node.voice !== undefined && props.threadRef !== undefined ? (
              <div className="flow-root min-w-0">
                <TreeChatSpeakerAvatar
                  role={node.role}
                  unseen={props.unseen}
                  done={doneState.done}
                  assistantAvatar={props.assistantAvatar}
                />
                <div className="flex min-w-0 flex-col gap-1.5">
                  {node.text.trim().length > 0 ? (
                    <TreeChatMarkdown
                      text={node.text}
                      role={node.role}
                      threadRef={props.threadRef}
                      cwd={props.cwd}
                      onQuote={handleRichQuote}
                    />
                  ) : null}
                  <VoiceTranscriptSegment
                    attachmentId={node.voice.attachmentId}
                    entry={node.voice}
                    file={treeVoiceToFileAttachment(node.voice)}
                    environmentId={props.threadRef.environmentId}
                    bubbleVariant={false}
                    onRetry={async () => {
                      const result = await retryChatVoiceTranscription(
                        props.threadRef!.environmentId,
                        {
                          threadId: props.threadRef!.threadId,
                          messageId: treeChatVoiceMessageId(node.id),
                          attachmentId: node.voice!.attachmentId,
                        },
                      );
                      return result._tag === "Success" && result.value.retried;
                    }}
                    renderText={(segmentText) => (
                      <TreeChatMarkdown
                        text={segmentText}
                        role={node.role}
                        threadRef={props.threadRef}
                        cwd={props.cwd}
                        onQuote={handleRichQuote}
                      />
                    )}
                  />
                </div>
              </div>
            ) : richKind === "visual" ? (
              segments.map((segment, index) => {
                const isFirst = index === 0;
                if (segment.kind === "prose") {
                  const isLead = isFirst;
                  const maxHeight = isLead
                    ? TREE_CARD_VISUAL_LEAD_MAX_HEIGHT
                    : TREE_CARD_VISUAL_TAIL_MAX_HEIGHT;
                  return (
                    <div key={segment.key} className={cn("relative", !isFirst && "mt-2")}>
                      <div
                        data-slot="tree-chat-prose-segment"
                        data-prose-position={isLead ? "lead" : "tail"}
                        style={clamped ? { maxHeight: `${maxHeight}px` } : undefined}
                        className={cn(
                          "flow-root min-w-0",
                          clamped && "cursor-pointer overflow-y-hidden",
                        )}
                      >
                        {isFirst ? (
                          <TreeChatSpeakerAvatar
                            role={node.role}
                            unseen={props.unseen}
                            done={doneState.done}
                            assistantAvatar={props.assistantAvatar}
                          />
                        ) : null}
                        <TreeChatMarkdown
                          text={segment.markdown}
                          role={node.role}
                          threadRef={props.threadRef}
                          cwd={props.cwd}
                          onQuote={handleRichQuote}
                        />
                      </div>
                      <div
                        data-slot="tree-chat-prose-fade"
                        aria-hidden="true"
                        className={cn(
                          "pointer-events-none absolute inset-x-0 bottom-0 hidden h-8 bg-linear-to-t to-transparent",
                          isUser ? "from-message via-message/80" : "from-card via-card/80",
                        )}
                      />
                    </div>
                  );
                }
                return (
                  <div
                    key={segment.key}
                    data-slot="tree-chat-visual-segment"
                    className={cn("min-w-0", !isFirst && "mt-1.5")}
                  >
                    {isFirst ? (
                      <div className="mb-1.5 flow-root">
                        <TreeChatSpeakerAvatar
                          role={node.role}
                          unseen={props.unseen}
                          done={doneState.done}
                          assistantAvatar={props.assistantAvatar}
                        />
                      </div>
                    ) : null}
                    <TreeChatMarkdown
                      text={segment.markdown}
                      role={node.role}
                      threadRef={props.threadRef}
                      cwd={props.cwd}
                      onQuote={handleRichQuote}
                    />
                  </div>
                );
              })
            ) : (
              <>
                <TreeChatSpeakerAvatar
                  role={node.role}
                  unseen={props.unseen}
                  done={doneState.done}
                  assistantAvatar={props.assistantAvatar}
                />
                <TreeChatMarkdown
                  text={node.text}
                  role={node.role}
                  threadRef={props.threadRef}
                  cwd={props.cwd}
                  onQuote={handleRichQuote}
                />
              </>
            )}
          </div>
          {clampWholeBody ? (
            <div
              data-slot="tree-chat-card-fade"
              aria-hidden="true"
              className={cn(
                "pointer-events-none absolute inset-x-0 bottom-0 h-9 bg-linear-to-t to-transparent",
                isUser ? "from-message via-message/80" : "from-card via-card/80",
              )}
            />
          ) : null}
        </div>

        <TreeChatReactionBar
          nodeId={node.id}
          reactions={node.reactions}
          onToggleReaction={props.onToggleReaction}
        />

        {showActions ? (
          <div
            data-slot="tree-chat-card-actions"
            className="mt-2 flex items-center justify-between gap-1"
          >
            <div className="flex items-center gap-0.5">
              <Button
                type="button"
                size="icon-sm"
                variant="ghost-muted"
                data-slot="tree-chat-reply-trigger"
                aria-label="Reply"
                title="Reply"
                onPointerDown={(event) => event.stopPropagation()}
                onMouseUp={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  props.onFocus(node.id);
                  props.onOpenComposer(node.id, { kind: "reply", quote: null });
                }}
              >
                <CornerDownRight className="size-3.5" />
              </Button>
              {isUser && node.voice === undefined ? (
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost-muted"
                  data-slot="tree-chat-edit-trigger"
                  aria-label="Edit"
                  title="Edit"
                  onPointerDown={(event) => event.stopPropagation()}
                  onMouseUp={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    props.onFocus(node.id);
                    props.onOpenComposer(node.id, { kind: "edit" });
                  }}
                >
                  <Pencil className="size-3.5" />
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
            <Button
              type="button"
              size="icon-sm"
              variant="ghost-muted"
              data-slot="tree-chat-done-trigger"
              data-done-state={doneState.done ? "done" : "undone"}
              data-done-mode={doneState.manualOverride === null ? "auto" : "manual"}
              aria-pressed={doneState.done}
              aria-label={doneLabel}
              title={doneLabel}
              onPointerDown={(event) => event.stopPropagation()}
              onMouseUp={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                props.onToggleDone(node.id, computeNextManualDoneOverride(doneState));
              }}
            >
              {doneState.done ? (
                <CheckCircle2 className="size-3.5 text-success/75" />
              ) : (
                <Circle className="size-3.5 opacity-60" />
              )}
            </Button>
          </div>
        ) : null}
      </article>

      {composer !== null ? (
        <TreeChatInlineComposer
          key={composer.kind}
          nodeId={node.id}
          nodeText={node.text}
          threadRef={props.threadRef}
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
