import { describe, expect, it } from "vite-plus/test";

import {
  resolveNonOverlappingSelectionToolbarPosition,
  type SelectionToolbarPoint,
  type SelectionToolbarPositionInput,
  type SelectionToolbarRect,
} from "./selectionToolbarPosition";

function rectContainsPoint(rect: SelectionToolbarRect, point: SelectionToolbarPoint): boolean {
  return (
    point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom
  );
}

function rectsOverlap(a: SelectionToolbarRect, b: SelectionToolbarRect): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function toolbarBox(
  pos: SelectionToolbarPoint,
  size: { width: number; height: number },
): SelectionToolbarRect {
  return {
    left: pos.x,
    top: pos.y,
    right: pos.x + size.width,
    bottom: pos.y + size.height,
  };
}

function visibleSelectionRect(input: SelectionToolbarPositionInput): SelectionToolbarRect {
  const clipLeft = Math.max(input.bounds.left, 0);
  const clipRight = Math.min(input.bounds.right, input.viewport.width);
  const clipTop = Math.max(input.bounds.top, 0);
  const clipBottom = Math.min(input.bounds.bottom, input.viewport.height);
  return {
    left: Math.max(input.selection.left ?? clipLeft, clipLeft),
    right: Math.min(input.selection.right ?? clipRight, clipRight),
    top: Math.max(input.selection.top, clipTop),
    bottom: Math.min(input.selection.bottom, clipBottom),
  };
}

describe("resolveNonOverlappingSelectionToolbarPosition", () => {
  const viewport = { width: 1200, height: 800 };
  const bounds = { left: 260, top: 48, right: 1200, bottom: 660 };
  const size = { width: 220, height: 36 };

  it("places a single-line selection toolbar above the text and clear of the release point", () => {
    const input: SelectionToolbarPositionInput = {
      bounds,
      viewport,
      selection: { left: 360, top: 240, right: 640, bottom: 262 },
      anchorLeft: 360,
      release: { x: 635, y: 252 },
      size,
      allowOutsideBounds: true,
    };

    const pos = resolveNonOverlappingSelectionToolbarPosition(input);
    const box = toolbarBox(pos, size);

    expect(box.bottom).toBeLessThanOrEqual(input.selection.top);
    expect(rectsOverlap(box, visibleSelectionRect(input))).toBe(false);
    expect(rectContainsPoint(box, input.release!)).toBe(false);
  });

  it("prefers below for a downward multi-line drag while keeping cursor and text clear", () => {
    const input: SelectionToolbarPositionInput = {
      bounds,
      viewport,
      selection: { left: 360, top: 140, right: 860, bottom: 380 },
      anchorLeft: 360,
      release: { x: 700, y: 372 },
      size,
      allowOutsideBounds: true,
    };

    const pos = resolveNonOverlappingSelectionToolbarPosition(input);
    const box = toolbarBox(pos, size);

    expect(box.top).toBeGreaterThanOrEqual(input.selection.bottom);
    expect(rectsOverlap(box, visibleSelectionRect(input))).toBe(false);
    expect(rectContainsPoint(box, input.release!)).toBe(false);
  });

  it("avoids the release point when the user drags above the selection into the above band", () => {
    const input: SelectionToolbarPositionInput = {
      bounds,
      viewport,
      selection: { left: 360, top: 240, right: 700, bottom: 262 },
      anchorLeft: 360,
      release: { x: 520, y: 218 },
      size,
      allowOutsideBounds: true,
    };

    const pos = resolveNonOverlappingSelectionToolbarPosition(input);
    const box = toolbarBox(pos, size);

    expect(rectsOverlap(box, visibleSelectionRect(input))).toBe(false);
    expect(rectContainsPoint(box, input.release!)).toBe(false);
  });

  it("avoids the release point when the user overshoots below a multi-line selection", () => {
    const input: SelectionToolbarPositionInput = {
      bounds,
      viewport,
      selection: { left: 360, top: 140, right: 860, bottom: 380 },
      anchorLeft: 360,
      release: { x: 520, y: 400 },
      size,
      allowOutsideBounds: true,
    };

    const pos = resolveNonOverlappingSelectionToolbarPosition(input);
    const box = toolbarBox(pos, size);

    expect(rectsOverlap(box, visibleSelectionRect(input))).toBe(false);
    expect(rectContainsPoint(box, input.release!)).toBe(false);
  });

  it("flips below when the selection is at the very top of bounds", () => {
    const input: SelectionToolbarPositionInput = {
      bounds,
      viewport,
      selection: { left: 360, top: 52, right: 700, bottom: 74 },
      anchorLeft: 360,
      release: { x: 520, y: 64 },
      size,
      allowOutsideBounds: true,
    };

    const pos = resolveNonOverlappingSelectionToolbarPosition(input);
    const box = toolbarBox(pos, size);

    expect(box.top).toBeGreaterThanOrEqual(input.selection.bottom);
    expect(rectsOverlap(box, visibleSelectionRect(input))).toBe(false);
    expect(rectContainsPoint(box, input.release!)).toBe(false);
  });

  it("places beside a full-height centered selection inside bounds without overlapping text", () => {
    const input: SelectionToolbarPositionInput = {
      bounds,
      viewport,
      selection: { left: 480, top: 20, right: 940, bottom: 720 },
      anchorLeft: 480,
      release: { x: 910, y: 500 },
      size,
      allowOutsideBounds: true,
    };

    const pos = resolveNonOverlappingSelectionToolbarPosition(input);
    const box = toolbarBox(pos, size);

    expect(rectsOverlap(box, visibleSelectionRect(input))).toBe(false);
    expect(rectContainsPoint(box, input.release!)).toBe(false);
    expect(box.left).toBeGreaterThanOrEqual(bounds.left);
    expect(box.right).toBeLessThanOrEqual(bounds.right);
  });

  it("steps outside bounds into the window when a full-width selection fills the scroll container", () => {
    const narrowViewport = { width: 520, height: 700 };
    const narrowBounds = { left: 0, top: 48, right: 520, bottom: 560 };
    const input: SelectionToolbarPositionInput = {
      bounds: narrowBounds,
      viewport: narrowViewport,
      selection: { left: 16, top: 48, right: 504, bottom: 560 },
      anchorLeft: 16,
      release: { x: 400, y: 540 },
      size,
      allowOutsideBounds: true,
    };

    const pos = resolveNonOverlappingSelectionToolbarPosition(input);
    const box = toolbarBox(pos, size);

    expect(rectsOverlap(box, visibleSelectionRect(input))).toBe(false);
    expect(rectContainsPoint(box, input.release!)).toBe(false);
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(narrowViewport.width);
    expect(box.top).toBeGreaterThanOrEqual(0);
    expect(box.bottom).toBeLessThanOrEqual(narrowViewport.height);
  });

  it("uses space inside the outer window margin rather than overlapping a full-height selection", () => {
    const tightViewport = { width: 520, height: 600 };
    const tightBounds = { left: 0, top: 44, right: 520, bottom: 600 };
    const input: SelectionToolbarPositionInput = {
      bounds: tightBounds,
      viewport: tightViewport,
      selection: { left: 8, top: 44, right: 512, bottom: 600 },
      anchorLeft: 8,
      release: { x: 300, y: 200 },
      size: { width: 220, height: 38 },
      allowOutsideBounds: true,
    };

    const pos = resolveNonOverlappingSelectionToolbarPosition(input);
    const box = toolbarBox(pos, input.size);

    expect(rectsOverlap(box, visibleSelectionRect(input))).toBe(false);
    expect(rectContainsPoint(box, input.release!)).toBe(false);
    expect(box.top).toBeGreaterThanOrEqual(0);
    expect(box.bottom).toBeLessThanOrEqual(44);
  });

  it("falls through to the window container when a short bottom pane cannot fit the toolbar height", () => {
    const shortBounds = { left: 0, top: 756, right: 1200, bottom: 800 };
    const input: SelectionToolbarPositionInput = {
      bounds: shortBounds,
      viewport,
      selection: { left: 360, top: 764, right: 640, bottom: 786 },
      anchorLeft: 360,
      release: { x: 500, y: 776 },
      size: { width: 220, height: 38 },
      allowOutsideBounds: true,
    };

    const pos = resolveNonOverlappingSelectionToolbarPosition(input);
    const box = toolbarBox(pos, input.size);

    expect(rectsOverlap(box, visibleSelectionRect(input))).toBe(false);
    expect(rectContainsPoint(box, input.release!)).toBe(false);
    expect(box.top).toBeGreaterThanOrEqual(0);
    expect(box.bottom).toBeLessThanOrEqual(viewport.height);
  });

  it("pins to the top rather than the bottom when a full-bounds selection has no release coordinates", () => {
    const iframeBounds = { left: 100, top: 100, right: 620, bottom: 380 };
    const input: SelectionToolbarPositionInput = {
      bounds: iframeBounds,
      viewport,
      selection: { top: 100, bottom: 380 },
      anchorLeft: 120,
      release: null,
      size,
      allowOutsideBounds: false,
    };

    const pos = resolveNonOverlappingSelectionToolbarPosition(input);
    expect(pos.y).toBe(iframeBounds.top + 8);
  });

  it("places full-width menus above or below selected text inside narrow bounds without right overflow", () => {
    const narrowBounds = { left: 100, top: 80, right: 320, bottom: 480 };
    const fullWidthSize = { width: 220, height: 64 };
    const input: SelectionToolbarPositionInput = {
      bounds: narrowBounds,
      viewport,
      selection: { left: 108, right: 312, top: 200, bottom: 260 },
      anchorLeft: 108,
      release: { x: 280, y: 255 },
      size: fullWidthSize,
      allowOutsideBounds: false,
    };

    const pos = resolveNonOverlappingSelectionToolbarPosition(input);
    const box = toolbarBox(pos, fullWidthSize);
    expect(box.left).toBeGreaterThanOrEqual(narrowBounds.left);
    expect(box.right).toBeLessThanOrEqual(narrowBounds.right);
    expect(rectsOverlap(box, visibleSelectionRect(input))).toBe(false);
    expect(rectContainsPoint(box, input.release!)).toBe(false);
  });

  it("uses edge space in fallback when the 8px margin would force the toolbar over the pointer", () => {
    const shortBounds = { left: 0, top: 0, right: 320, bottom: 80 };
    const input: SelectionToolbarPositionInput = {
      bounds: shortBounds,
      viewport,
      selection: { left: 0, right: 320, top: 0, bottom: 80 },
      anchorLeft: 40,
      release: { x: 160, y: 40 },
      size: { width: 220, height: 38 },
      allowOutsideBounds: false,
    };

    const pos = resolveNonOverlappingSelectionToolbarPosition(input);
    const box = toolbarBox(pos, input.size);
    expect(box.top).toBeGreaterThanOrEqual(0);
    expect(box.bottom).toBeLessThanOrEqual(80);
    expect(rectContainsPoint(box, input.release!)).toBe(false);
  });

  it("keeps the release point outside the toolbar across a grid of drag release coordinates", () => {
    const selections: SelectionToolbarRect[] = [
      { left: 320, top: 60, right: 620, bottom: 82 },
      { left: 320, top: 280, right: 780, bottom: 302 },
      { left: 320, top: 200, right: 900, bottom: 440 },
      { left: 320, top: 620, right: 860, bottom: 650 },
      { left: 280, top: 48, right: 1180, bottom: 660 },
    ];

    for (const selection of selections) {
      for (let rx = 270; rx <= 1190; rx += 115) {
        for (let ry = 40; ry <= 690; ry += 65) {
          const input: SelectionToolbarPositionInput = {
            bounds,
            viewport,
            selection,
            anchorLeft: selection.left,
            release: { x: rx, y: ry },
            size,
            allowOutsideBounds: true,
          };
          const pos = resolveNonOverlappingSelectionToolbarPosition(input);
          const box = toolbarBox(pos, size);

          expect(rectsOverlap(box, visibleSelectionRect(input))).toBe(false);
          expect(rectContainsPoint(box, { x: rx, y: ry })).toBe(false);
        }
      }
    }
  });
});
