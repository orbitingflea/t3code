import { describe, expect, it } from "vite-plus/test";
import {
  resolveNonOverlappingSelectionToolbarPosition,
  type SelectionToolbarPoint,
  type SelectionToolbarPositionInput,
  type SelectionToolbarRect,
} from "./selectionToolbarPosition";

const viewport = { width: 1280, height: 720 };
const bounds: SelectionToolbarRect = { left: 260, top: 48, right: 1200, bottom: 680 };
const size = { width: 220, height: 38 };

function boxFor(pos: SelectionToolbarPoint, dims = size): SelectionToolbarRect {
  return { left: pos.x, top: pos.y, right: pos.x + dims.width, bottom: pos.y + dims.height };
}

function overlaps(a: SelectionToolbarRect, b: SelectionToolbarRect): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function contains(rect: SelectionToolbarRect, pt: SelectionToolbarPoint): boolean {
  return pt.x >= rect.left && pt.x <= rect.right && pt.y >= rect.top && pt.y <= rect.bottom;
}

describe("resolveNonOverlappingSelectionToolbarPosition", () => {
  it("places above a single-line selection clear of both text and release point", () => {
    const selection = { left: 320, top: 280, right: 640, bottom: 302 };
    const release = { x: 635, y: 291 };
    const pos = resolveNonOverlappingSelectionToolbarPosition({
      bounds,
      viewport,
      selection,
      anchorLeft: selection.left,
      release,
      size,
      allowOutsideBounds: true,
    });
    const box = boxFor(pos);

    expect(box.bottom).toBeLessThanOrEqual(selection.top);
    expect(overlaps(box, selection)).toBe(false);
    expect(contains(box, release)).toBe(false);
  });

  it("places below a multi-line downward drag clear of text and release point", () => {
    const selection = { left: 320, top: 180, right: 860, bottom: 420 };
    const release = { x: 740, y: 412 };
    const pos = resolveNonOverlappingSelectionToolbarPosition({
      bounds,
      viewport,
      selection,
      anchorLeft: selection.left,
      release,
      size,
      allowOutsideBounds: true,
    });
    const box = boxFor(pos);

    expect(box.top).toBeGreaterThanOrEqual(selection.bottom);
    expect(overlaps(box, selection)).toBe(false);
    expect(contains(box, release)).toBe(false);
  });

  it("moves clear of an upward drag release point that overshoots above the selection", () => {
    const selection = { left: 320, top: 220, right: 860, bottom: 320 };
    const release = { x: 450, y: 196 };
    const pos = resolveNonOverlappingSelectionToolbarPosition({
      bounds,
      viewport,
      selection,
      anchorLeft: selection.left,
      release,
      size,
      allowOutsideBounds: true,
    });
    const box = boxFor(pos);

    expect(overlaps(box, selection)).toBe(false);
    expect(contains(box, release)).toBe(false);
  });

  it("places beside a tall selection that fills the pane vertically", () => {
    const selection = { left: 320, top: 48, right: 860, bottom: 680 };
    const release = { x: 620, y: 360 };
    const pos = resolveNonOverlappingSelectionToolbarPosition({
      bounds,
      viewport,
      selection,
      anchorLeft: selection.left,
      release,
      size,
      allowOutsideBounds: true,
    });
    const box = boxFor(pos);

    expect(overlaps(box, selection)).toBe(false);
    expect(contains(box, release)).toBe(false);
  });

  it("steps into outerBounds when a multi-line selection fills a short HTML preview frame", () => {
    const frameBounds = { left: 190, top: 100, right: 790, bottom: 308 };
    const outerBounds = { left: 0, top: 0, right: 1100, bottom: 740 };
    const selection = { left: 190, right: 744, top: 137, bottom: 292 };

    for (const release of [
      { x: 477, y: 144 },
      { x: 552, y: 288 },
    ]) {
      const pos = resolveNonOverlappingSelectionToolbarPosition({
        bounds: frameBounds,
        outerBounds,
        viewport: { width: 1100, height: 740 },
        selection,
        anchorLeft: selection.left,
        release,
        size: { width: 211, height: 38 },
      });
      const box = boxFor(pos, { width: 211, height: 38 });

      expect(overlaps(box, selection)).toBe(false);
      expect(contains(box, release)).toBe(false);
      expect(box.top).toBeGreaterThanOrEqual(outerBounds.top);
      expect(box.bottom).toBeLessThanOrEqual(outerBounds.bottom);
    }
  });

  it("fits full-width wrapped menus in narrow bounds without right-edge overflow", () => {
    const narrowBounds = { left: 100, top: 80, right: 320, bottom: 480 };
    const fullWidthSize = { width: 220, height: 64 };
    const selection = { left: 108, right: 312, top: 200, bottom: 260 };
    const release = { x: 280, y: 255 };
    const pos = resolveNonOverlappingSelectionToolbarPosition({
      bounds: narrowBounds,
      viewport,
      selection,
      anchorLeft: selection.left,
      release,
      size: fullWidthSize,
    });
    const box = boxFor(pos, fullWidthSize);

    expect(box.left).toBeGreaterThanOrEqual(narrowBounds.left);
    expect(box.right).toBeLessThanOrEqual(narrowBounds.right);
    expect(overlaps(box, selection)).toBe(false);
    expect(contains(box, release)).toBe(false);
  });

  it("keeps the release point outside the toolbar on full-viewport fallback", () => {
    const input: SelectionToolbarPositionInput = {
      bounds: { left: 0, top: 0, right: 320, bottom: 80 },
      viewport,
      selection: { left: 0, right: 320, top: 0, bottom: 80 },
      anchorLeft: 40,
      release: { x: 160, y: 40 },
      size,
    };
    const pos = resolveNonOverlappingSelectionToolbarPosition(input);
    const box = boxFor(pos);

    expect(box.top).toBeGreaterThanOrEqual(0);
    expect(box.bottom).toBeLessThanOrEqual(80);
    expect(contains(box, input.release!)).toBe(false);
  });

  it("uses space between an upward-drag release point and the selection instead of overlapping text", () => {
    const fullViewport: SelectionToolbarRect = { left: 0, top: 0, right: 1280, bottom: 720 };
    const selection = { left: 0, right: 1280, top: 100, bottom: 720 };
    const release = { x: 400, y: 20 };
    const pos = resolveNonOverlappingSelectionToolbarPosition({
      bounds: fullViewport,
      viewport,
      selection,
      anchorLeft: 0,
      release,
      size,
    });
    const box = boxFor(pos);

    expect(box.top).toBeGreaterThan(release.y);
    expect(box.bottom).toBeLessThanOrEqual(selection.top);
    expect(overlaps(box, selection)).toBe(false);
    expect(contains(box, release)).toBe(false);
  });

  it("uses space between the selection and a downward-drag release point near the viewport bottom", () => {
    const fullViewport: SelectionToolbarRect = { left: 0, top: 0, right: 1280, bottom: 720 };
    const selection = { left: 0, right: 1280, top: 0, bottom: 600 };
    const release = { x: 400, y: 700 };
    const pos = resolveNonOverlappingSelectionToolbarPosition({
      bounds: fullViewport,
      viewport,
      selection,
      anchorLeft: 0,
      release,
      size,
    });
    const box = boxFor(pos);

    expect(box.top).toBeGreaterThanOrEqual(selection.bottom);
    expect(box.bottom).toBeLessThan(release.y);
    expect(overlaps(box, selection)).toBe(false);
    expect(contains(box, release)).toBe(false);
  });

  it("shifts sideways in fallback when vertical space cannot clear the release point", () => {
    const container: SelectionToolbarRect = { left: 0, top: 0, right: 600, bottom: 60 };
    const release = { x: 300, y: 30 };
    const pos = resolveNonOverlappingSelectionToolbarPosition({
      bounds: container,
      viewport,
      selection: container,
      anchorLeft: 0,
      release,
      size,
    });
    const box = boxFor(pos);

    expect(box.left).toBeGreaterThanOrEqual(container.left);
    expect(box.right).toBeLessThanOrEqual(container.right);
    expect(box.top).toBeGreaterThanOrEqual(container.top);
    expect(box.bottom).toBeLessThanOrEqual(container.bottom);
    expect(contains(box, release)).toBe(false);
  });
});
