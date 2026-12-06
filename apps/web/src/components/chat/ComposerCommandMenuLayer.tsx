import { type ReactNode, useDeferredValue, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { observeResize } from "~/lib/observeResize";

type ComposerCommandMenuPosition =
  | {
      placement: "above";
      bottom: number;
      left: number;
      maxHeight: number;
      width: number;
    }
  | {
      placement: "below";
      top: number;
      left: number;
      maxHeight: number;
      width: number;
    };

function composerCommandMenuPositionsEqual(
  a: ComposerCommandMenuPosition,
  b: ComposerCommandMenuPosition,
): boolean {
  if (
    a.placement !== b.placement ||
    a.left !== b.left ||
    a.maxHeight !== b.maxHeight ||
    a.width !== b.width
  ) {
    return false;
  }
  return a.placement === "above" && b.placement === "above"
    ? a.bottom === b.bottom
    : a.placement === "below" && b.placement === "below" && a.top === b.top;
}

/** Mounts the layer one deferred render after `open` turns true, so the keystroke that opened it paints first. */
export function DeferredComposerCommandMenuLayer({
  open,
  ...props
}: Parameters<typeof ComposerCommandMenuLayer>[0] & { open: boolean }) {
  const mounted = useDeferredValue(open, false);
  return open && mounted ? <ComposerCommandMenuLayer {...props} /> : null;
}

export function ComposerCommandMenuLayer(props: {
  anchor: HTMLElement | null;
  children: ReactNode;
  /** Keeps the 96px floor past the window top: the stash then loses its header, not its entries. */
  canOverflowTop?: boolean;
}) {
  const { anchor, canOverflowTop = false } = props;
  const [position, setPosition] = useState<ComposerCommandMenuPosition | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- positions the menu from the composer's DOM rect, tracking window resize, scroll and ancestor resizes
  useLayoutEffect(() => {
    if (!anchor) return;

    const updatePosition = () => {
      const form = anchor.closest<HTMLElement>('[data-chat-composer-form="true"]');
      const mainSurface = form?.querySelector<HTMLElement>(
        '[data-chat-composer-main-surface="true"]',
      );
      const rect = (mainSurface ?? form ?? anchor).getBoundingClientRect();
      const rootFontSizePx =
        Number.parseFloat(window.getComputedStyle(document.documentElement).fontSize) || 16;
      const drawerInsetRem = Number.parseFloat(
        window.getComputedStyle(form ?? anchor).getPropertyValue("--chat-composer-drawer-inset"),
      );
      const drawerInset = drawerInsetRem * rootFontSizePx;
      const width = rect.width - drawerInset * 2;
      if (width <= 0) {
        setPosition(null);
        return;
      }
      const header = form
        ?.closest<HTMLElement>("[data-chat-column]")
        ?.querySelector<HTMLElement>("[data-chat-header]");
      const headerBottom = header ? Math.max(0, header.getBoundingClientRect().bottom) : 0;
      const topInset = Math.max(24, headerBottom + 8);
      const composerOverlap = rootFontSizePx + 1;
      const spaceAbove = rect.top + composerOverlap;
      const bottom = window.innerHeight - spaceAbove;

      let next: ComposerCommandMenuPosition;
      if (canOverflowTop) {
        next = {
          placement: "above",
          bottom,
          left: rect.left + drawerInset,
          maxHeight: Math.max(96, spaceAbove - 24),
          width,
        };
      } else {
        const visibleAbove = Math.max(0, rect.top - topInset);
        const belowTop = rect.bottom + 6;
        const visibleBelow = Math.max(0, window.innerHeight - belowTop - 8);
        if (visibleAbove < 96 && visibleBelow > visibleAbove) {
          next = {
            placement: "below",
            top: belowTop,
            left: rect.left + drawerInset,
            maxHeight: visibleBelow,
            width,
          };
        } else {
          const availableHeight = Math.max(1, window.innerHeight - topInset);
          const maxHeight = Math.min(availableHeight, Math.max(96, visibleAbove + composerOverlap));
          next = {
            placement: "above",
            bottom: Math.min(bottom, window.innerHeight - topInset - maxHeight),
            left: rect.left + drawerInset,
            maxHeight,
            width,
          };
        }
      }
      setPosition((current) =>
        current && composerCommandMenuPositionsEqual(current, next) ? current : next,
      );
    };

    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);

    const observed: Element[] = [anchor];
    const header = anchor
      .closest<HTMLElement>("[data-chat-column]")
      ?.querySelector<HTMLElement>("[data-chat-header]");
    if (header) observed.push(header);
    for (let element = anchor.parentElement; element; element = element.parentElement) {
      observed.push(element);
    }
    const stopObserving = observeResize(observed, updatePosition);

    return () => {
      stopObserving();
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [anchor, canOverflowTop]);

  if (!anchor || !position) return null;

  return createPortal(
    <div
      className="pointer-events-auto fixed z-50 flex flex-col"
      data-composer-drawer-layer="true"
      data-composer-drawer-placement={position.placement}
      style={{
        ...(position.placement === "above" ? { bottom: position.bottom } : { top: position.top }),
        left: position.left,
        maxHeight: position.maxHeight,
        width: position.width,
      }}
    >
      {props.children}
    </div>,
    document.body,
  );
}
