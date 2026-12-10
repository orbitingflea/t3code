import { type ReactNode, useDeferredValue, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  type ComposerCommandMenuPosition,
  composerCommandMenuExtraObservedElements,
  composerCommandMenuLayerStyle,
  composerCommandMenuPositionsEqual,
  computeComposerCommandMenuPosition,
} from "~/fork/composerCommandMenuPlacement";
import { observeResize } from "~/lib/observeResize";
import { usePortalContainer } from "../ui/portal-container";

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
  const portalContainer = usePortalContainer();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- positions the menu from the composer's DOM rect, tracking window resize, scroll and ancestor resizes
  useLayoutEffect(() => {
    if (!anchor) return;
    // A thread pop-out shows the composer in another window than the one running this code.
    const view = anchor.ownerDocument.defaultView ?? window;

    const updatePosition = () => {
      const form = anchor.closest<HTMLElement>('[data-chat-composer-form="true"]');
      const mainSurface = form?.querySelector<HTMLElement>(
        '[data-chat-composer-main-surface="true"]',
      );
      const rect = (mainSurface ?? form ?? anchor).getBoundingClientRect();
      const rootFontSizePx =
        Number.parseFloat(view.getComputedStyle(view.document.documentElement).fontSize) || 16;
      const drawerInsetRem = Number.parseFloat(
        view.getComputedStyle(form ?? anchor).getPropertyValue("--chat-composer-drawer-inset"),
      );
      const drawerInset = drawerInsetRem * rootFontSizePx;
      const width = rect.width - drawerInset * 2;
      if (width <= 0) {
        setPosition(null);
        return;
      }
<<<<<<< d08a6773e53b8e2e1bc6132271685179d156eade
      const next = computeComposerCommandMenuPosition({
        form,
        rect,
        rootFontSizePx,
        drawerInset,
=======
      const composerOverlap = rootFontSizePx + 1;
      const spaceAbove = rect.top + composerOverlap;
      const bottom = view.innerHeight - spaceAbove;
      const floorHeight = Math.max(96, spaceAbove - 24);
      const maxHeight = canOverflowTop ? floorHeight : Math.min(floorHeight, view.innerHeight);
      const next = {
        // With too little room above, the menu slides down over the composer instead of past the window top.
        bottom: canOverflowTop ? bottom : Math.min(bottom, view.innerHeight - maxHeight),
        left: rect.left + drawerInset,
        maxHeight,
>>>>>>> 2a72675ef3aac2e2a652f1a872e15a88353d2a7a
        width,
        canOverflowTop,
      });
      setPosition((current) =>
        current && composerCommandMenuPositionsEqual(current, next) ? current : next,
      );
    };

    updatePosition();
    view.addEventListener("resize", updatePosition);
    view.addEventListener("scroll", updatePosition, true);

    const observed: Element[] = [anchor, ...composerCommandMenuExtraObservedElements(anchor)];
    for (let element = anchor.parentElement; element; element = element.parentElement) {
      observed.push(element);
    }
    const stopObserving = observeResize(observed, updatePosition);

    return () => {
      stopObserving();
      view.removeEventListener("resize", updatePosition);
      view.removeEventListener("scroll", updatePosition, true);
    };
  }, [anchor, canOverflowTop]);

  if (!anchor || !position) return null;

  return createPortal(
    // An open modal (such as a sheet at z-(--z-sheet)) marks the page aria-hidden; hide with it so z-50 can't paint over.
    <div
      className="pointer-events-auto fixed z-50 flex flex-col aria-hidden:hidden"
      data-composer-drawer-layer="true"
      data-composer-drawer-placement={position.placement}
      style={composerCommandMenuLayerStyle(position)}
    >
      {props.children}
    </div>,
    portalContainer ?? document.body,
  );
}
