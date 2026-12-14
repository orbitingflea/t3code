import { X } from "lucide-react";
import { createContext, useEffect, useImperativeHandle, useRef, type Ref } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../components/ui/button";
import { usePortalContainer } from "../../components/ui/portal-container";

export interface TreeChatLightboxImage {
  readonly src: string;
  readonly alt: string;
  readonly caption?: string | undefined;
}

export interface TreeChatRichTooltipHandle {
  readonly show: (text: string, clientX: number, clientY: number) => void;
  readonly hide: () => void;
}

export interface TreeChatRichInteractionContextValue {
  readonly onShowTooltip: (text: string, clientX: number, clientY: number) => void;
  readonly onHideTooltip: () => void;
  readonly onPreviewImage: (image: TreeChatLightboxImage) => void;
}

const NOOP_RICH_INTERACTION: TreeChatRichInteractionContextValue = {
  onShowTooltip: () => undefined,
  onHideTooltip: () => undefined,
  onPreviewImage: () => undefined,
};

export const TreeChatRichInteractionContext =
  createContext<TreeChatRichInteractionContextValue>(NOOP_RICH_INTERACTION);

/**
 * Imperatively positioned floating tooltip for rich-block hover details so pointer movement
 * across SVG bars or diff lines never triggers React re-renders of the tree stage.
 */
export function TreeChatRichTooltip({ ref }: { readonly ref: Ref<TreeChatRichTooltipHandle> }) {
  const portalContainer = usePortalContainer();
  const tipRef = useRef<HTMLDivElement | null>(null);

  useImperativeHandle(ref, () => ({
    show: (text: string, clientX: number, clientY: number) => {
      const tip = tipRef.current;
      if (!tip) return;
      tip.textContent = text;
      tip.hidden = false;
      const margin = 10;
      const winW = tip.ownerDocument.defaultView?.innerWidth ?? window.innerWidth;
      const winH = tip.ownerDocument.defaultView?.innerHeight ?? window.innerHeight;
      const rect = tip.getBoundingClientRect();
      const left = Math.max(margin, Math.min(clientX + 14, winW - rect.width - margin));
      const preferAbove = clientY > winH * 0.7;
      const rawTop = preferAbove ? clientY - rect.height - 12 : clientY + 12;
      const top = Math.max(margin, Math.min(rawTop, winH - rect.height - margin));
      tip.style.left = `${Math.round(left)}px`;
      tip.style.top = `${Math.round(top)}px`;
    },
    hide: () => {
      const tip = tipRef.current;
      if (!tip || tip.hidden) return;
      tip.hidden = true;
    },
  }));

  const target = portalContainer ?? document.body;
  return createPortal(
    <div
      ref={tipRef}
      hidden
      role="tooltip"
      data-slot="tree-chat-rich-tooltip"
      className="pointer-events-none fixed z-50 max-w-[min(320px,88vw)] rounded-lg border border-border/80 bg-popover px-2.5 py-1.5 text-xs leading-snug text-popover-foreground shadow-md [overflow-wrap:anywhere] dark:border-white/15 dark:shadow-xl dark:shadow-black/65"
    />,
    target,
  );
}

/** Quiet full-size image lightbox for embedded local and remote images inside Tree Chat cards. */
export function TreeChatImageLightbox(props: {
  readonly image: TreeChatLightboxImage | null;
  readonly onClose: () => void;
}) {
  const { image, onClose } = props;
  const portalContainer = usePortalContainer();
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- captures Escape before canvas handlers and moves focus to the lightbox close button
  useEffect(() => {
    if (image === null) return;
    closeButtonRef.current?.focus({ preventScroll: true });
    const win = closeButtonRef.current?.ownerDocument.defaultView ?? window;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    win.addEventListener("keydown", onKeyDown, true);
    return () => {
      win.removeEventListener("keydown", onKeyDown, true);
    };
  }, [image, onClose]);

  if (image === null) return null;

  const target = portalContainer ?? document.body;
  const caption = image.caption?.trim() ?? "";

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={image.alt || caption || "Image preview"}
      data-slot="tree-chat-image-lightbox"
      className="fixed inset-0 z-60 flex cursor-zoom-out flex-col items-center justify-center gap-3 bg-black/80 p-6 backdrop-blur-xs"
      onPointerDown={(event) => event.stopPropagation()}
      onMouseUp={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="absolute top-4 right-4 z-10">
        <Button
          ref={closeButtonRef}
          type="button"
          size="icon"
          variant="media-close"
          data-slot="tree-chat-lightbox-close"
          aria-label="Close image preview"
          title="Close image preview"
          onClick={(event) => {
            event.stopPropagation();
            onClose();
          }}
        >
          <X className="size-4" />
        </Button>
      </div>
      <img
        src={image.src}
        alt={image.alt}
        data-slot="tree-chat-lightbox-image"
        draggable={false}
        className="max-h-[82vh] max-w-[min(92vw,1120px)] cursor-default rounded-xl border border-white/15 bg-card object-contain shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      />
      {caption.length > 0 ? (
        <p
          data-slot="tree-chat-lightbox-caption"
          className="m-0 max-w-[min(88vw,720px)] text-center text-sm text-white/90"
          onClick={(event) => {
            event.stopPropagation();
            onClose();
          }}
        >
          {caption}
        </p>
      ) : null}
    </div>,
    target,
  );
}
