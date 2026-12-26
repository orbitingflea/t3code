import type { CSSProperties } from "react";
import "./composerCommandMenuPlacement.css";

export type ComposerCommandMenuPosition =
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

export function composerCommandMenuPositionsEqual(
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

function findChatHeader(element: HTMLElement | null): HTMLElement | null {
  return (
    element
      ?.closest<HTMLElement>("[data-chat-column]")
      ?.querySelector<HTMLElement>("[data-chat-header]") ?? null
  );
}

export function composerCommandMenuExtraObservedElements(anchor: HTMLElement): Element[] {
  const header = findChatHeader(anchor);
  return header ? [header] : [];
}

export function computeComposerCommandMenuPosition(input: {
  form: HTMLElement | null;
  rect: DOMRect;
  rootFontSizePx: number;
  drawerInset: number;
  width: number;
  canOverflowTop: boolean;
  viewportHeight?: number;
}): ComposerCommandMenuPosition {
  const {
    form,
    rect,
    rootFontSizePx,
    drawerInset,
    width,
    canOverflowTop,
    viewportHeight = window.innerHeight,
  } = input;
  const header = findChatHeader(form);
  const headerBottom = header ? Math.max(0, header.getBoundingClientRect().bottom) : 0;
  const topInset = Math.max(24, headerBottom + 8);
  const composerOverlap = rootFontSizePx + 1;
  const spaceAbove = rect.top + composerOverlap;
  const bottom = viewportHeight - spaceAbove;

  if (canOverflowTop) {
    return {
      placement: "above",
      bottom,
      left: rect.left + drawerInset,
      maxHeight: Math.max(96, spaceAbove - 24),
      width,
    };
  }

  const visibleAbove = Math.max(0, rect.top - topInset);
  const belowTop = rect.bottom + 6;
  const visibleBelow = Math.max(0, viewportHeight - belowTop - 8);
  if (visibleAbove < 96 && visibleBelow > visibleAbove) {
    return {
      placement: "below",
      top: belowTop,
      left: rect.left + drawerInset,
      maxHeight: visibleBelow,
      width,
    };
  }

  const availableHeight = Math.max(1, viewportHeight - topInset);
  const maxHeight = Math.min(availableHeight, Math.max(96, visibleAbove + composerOverlap));
  return {
    placement: "above",
    bottom: Math.min(bottom, viewportHeight - topInset - maxHeight),
    left: rect.left + drawerInset,
    maxHeight,
    width,
  };
}

export function composerCommandMenuLayerStyle(
  position: ComposerCommandMenuPosition,
): CSSProperties {
  return {
    ...(position.placement === "above" ? { bottom: position.bottom } : { top: position.top }),
    left: position.left,
    maxHeight: position.maxHeight,
    width: position.width,
  };
}
