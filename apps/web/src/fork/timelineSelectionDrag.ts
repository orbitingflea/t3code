/**
 * Watches the reader drag a text selection in the timeline.
 */
export function observeTimelineSelectionDrag(scrollNode: HTMLElement): {
  /** The primary button is down and a selection in the timeline is not collapsed. */
  readonly isDragging: () => boolean;
  readonly dispose: () => void;
} {
  const doc = scrollNode.ownerDocument;
  const view = doc.defaultView ?? window;
  let activePointerId: number | null = null;
  const end = () => {
    activePointerId = null;
    view.removeEventListener("pointermove", handlePointerMove, true);
    view.removeEventListener("pointerup", handlePointerEnd, true);
    view.removeEventListener("pointercancel", handlePointerEnd, true);
  };
  const handlePointerMove = (event: PointerEvent) => {
    if (event.pointerId !== activePointerId) return;
    // A chorded press releases the primary button with a move, not a pointerup.
    if ((event.buttons & 1) === 0) end();
  };
  const handlePointerEnd = (event: PointerEvent) => {
    if (event.pointerId === activePointerId) end();
  };
  const handlePointerDown = (event: PointerEvent) => {
    if (event.button !== 0 || !event.isPrimary) return;
    end();
    activePointerId = event.pointerId;
    // The drag goes on outside the timeline, and the release can land outside the window.
    view.addEventListener("pointermove", handlePointerMove, { capture: true, passive: true });
    view.addEventListener("pointerup", handlePointerEnd, { capture: true, passive: true });
    view.addEventListener("pointercancel", handlePointerEnd, { capture: true, passive: true });
  };
  scrollNode.addEventListener("pointerdown", handlePointerDown, { passive: true });
  // A release in another window or tab reaches this page as a blur only.
  view.addEventListener("blur", end);
  const selectsInTimeline = () => {
    const selection = doc.getSelection();
    return (
      selection !== null && !selection.isCollapsed && scrollNode.contains(selection.anchorNode)
    );
  };
  return {
    isDragging: () => activePointerId !== null && selectsInTimeline(),
    dispose: () => {
      end();
      scrollNode.removeEventListener("pointerdown", handlePointerDown);
      view.removeEventListener("blur", end);
    },
  };
}
