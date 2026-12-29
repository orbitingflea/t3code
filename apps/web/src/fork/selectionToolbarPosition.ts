const TOOLBAR_GAP = 6;
const TOOLBAR_MARGIN = 8;
const CURSOR_CLEARANCE = 8;
const MIN_CURSOR_CLEARANCE = 2;
const MULTILINE_PREFER_BELOW_HEIGHT = 36;

export interface SelectionToolbarPoint {
  readonly x: number;
  readonly y: number;
}

export interface SelectionToolbarRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export interface SelectionToolbarPositionInput {
  readonly bounds: SelectionToolbarRect;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly selection: {
    readonly top: number;
    readonly bottom: number;
    readonly left?: number;
    readonly right?: number;
  };
  readonly anchorLeft: number;
  readonly release?: SelectionToolbarPoint | null;
  readonly size: { readonly width: number; readonly height: number };
  readonly allowOutsideBounds?: boolean;
}

function clamp(value: number, min: number, max: number): number {
  return min >= max ? min : Math.max(min, Math.min(value, max));
}

function makeBox(
  x: number,
  y: number,
  size: { readonly width: number; readonly height: number },
): SelectionToolbarRect {
  return { left: x, top: y, right: x + size.width, bottom: y + size.height };
}

function fitsInside(box: SelectionToolbarRect, container: SelectionToolbarRect): boolean {
  return (
    box.left >= container.left &&
    box.right <= container.right &&
    box.top >= container.top &&
    box.bottom <= container.bottom
  );
}

function disjointFrom(box: SelectionToolbarRect, avoid: SelectionToolbarRect): boolean {
  if (avoid.right <= avoid.left || avoid.bottom <= avoid.top) return true;
  return (
    box.right <= avoid.left ||
    box.left >= avoid.right ||
    box.bottom <= avoid.top ||
    box.top >= avoid.bottom
  );
}

function clearsPoint(
  box: SelectionToolbarRect,
  point: SelectionToolbarPoint | null | undefined,
  pad: number,
): boolean {
  if (!point) return true;
  return (
    point.x <= box.left - pad ||
    point.x >= box.right + pad ||
    point.y <= box.top - pad ||
    point.y >= box.bottom + pad
  );
}

function buildAxisCandidates(
  preferred: number,
  minEdge: number,
  maxEdge: number,
  span: number,
  releaseCoord: number | undefined,
  cursorPad: number,
): number[] {
  const minStart = Math.ceil(minEdge);
  const maxStart = Math.max(minStart, Math.floor(maxEdge - span));
  const candidates = [Math.round(clamp(preferred, minStart, maxStart))];
  if (releaseCoord !== undefined) {
    candidates.push(
      Math.ceil(releaseCoord + cursorPad),
      Math.floor(releaseCoord - cursorPad - span),
      minStart,
      maxStart,
    );
  }
  return candidates;
}

/**
 * Places a selection toolbar without overlapping visible selected text or the mouse release point.
 * Prefers above/below the selection inside `bounds`, then beside it, then outside `bounds` within
 * `viewport` when `allowOutsideBounds` is enabled.
 */
export function resolveNonOverlappingSelectionToolbarPosition(
  options: SelectionToolbarPositionInput,
): SelectionToolbarPoint {
  const { bounds, viewport, selection, anchorLeft, release, allowOutsideBounds = false } = options;
  const size = {
    width: Math.ceil(options.size.width),
    height: Math.ceil(options.size.height),
  };

  const clipLeft = Math.max(bounds.left, 0);
  const clipRight = Math.min(bounds.right, viewport.width);
  const clipTop = Math.max(bounds.top, 0);
  const clipBottom = Math.min(bounds.bottom, viewport.height);

  const avoidSelection: SelectionToolbarRect = {
    left: Math.floor(Math.max(selection.left ?? clipLeft, clipLeft)),
    right: Math.ceil(Math.min(selection.right ?? clipRight, clipRight)),
    top: Math.floor(Math.max(selection.top, clipTop)),
    bottom: Math.ceil(Math.min(selection.bottom, clipBottom)),
  };

  const innerContainer: SelectionToolbarRect = {
    left: Math.ceil(clipLeft + TOOLBAR_MARGIN),
    right: Math.floor(clipRight - TOOLBAR_MARGIN),
    top: Math.ceil(clipTop + TOOLBAR_MARGIN),
    bottom: Math.floor(clipBottom - TOOLBAR_MARGIN),
  };

  const fullClip: SelectionToolbarRect = {
    left: Math.floor(clipLeft),
    right: Math.ceil(clipRight),
    top: Math.floor(clipTop),
    bottom: Math.ceil(clipBottom),
  };

  const windowContainer: SelectionToolbarRect = {
    left: TOOLBAR_MARGIN,
    right: Math.floor(viewport.width - TOOLBAR_MARGIN),
    top: TOOLBAR_MARGIN,
    bottom: Math.floor(viewport.height - TOOLBAR_MARGIN),
  };

  const fullViewport: SelectionToolbarRect = {
    left: 0,
    right: Math.floor(viewport.width),
    top: 0,
    bottom: Math.floor(viewport.height),
  };

  const preferredX = release ? release.x - size.width / 2 : anchorLeft;
  const preferredSideY = release ? release.y - size.height / 2 : avoidSelection.top;
  const selectionMidY = (avoidSelection.top + avoidSelection.bottom) / 2;
  const preferBelow =
    Boolean(release) &&
    (release!.y > avoidSelection.bottom ||
      (avoidSelection.bottom - avoidSelection.top > MULTILINE_PREFER_BELOW_HEIGHT &&
        release!.y > selectionMidY));
  const preferLeft =
    Boolean(release) && release!.x < (avoidSelection.left + avoidSelection.right) / 2;

  const tryVerticalPlacement = (
    container: SelectionToolbarRect,
    gap: number,
    cursorPad: number,
  ): SelectionToolbarPoint | null => {
    const aboveY = Math.floor(avoidSelection.top - gap - size.height);
    const belowY = Math.ceil(avoidSelection.bottom + gap);
    const primaryY = preferBelow ? belowY : aboveY;
    const secondaryY = preferBelow ? aboveY : belowY;

    const xList = buildAxisCandidates(
      preferredX,
      container.left,
      container.right,
      size.width,
      release?.x,
      cursorPad,
    );
    const primaryX = xList[0]!;

    const orderedYs = [primaryY];
    if (release) {
      orderedYs.push(
        preferBelow
          ? Math.ceil(Math.max(belowY, release.y + cursorPad))
          : Math.floor(Math.min(aboveY, release.y - cursorPad - size.height)),
      );
    }
    orderedYs.push(secondaryY);
    if (release) {
      orderedYs.push(
        preferBelow
          ? Math.floor(Math.min(aboveY, release.y - cursorPad - size.height))
          : Math.ceil(Math.max(belowY, release.y + cursorPad)),
      );
    }

    for (const y of orderedYs) {
      const box = makeBox(primaryX, y, size);
      if (
        fitsInside(box, container) &&
        disjointFrom(box, avoidSelection) &&
        clearsPoint(box, release, cursorPad)
      ) {
        return { x: primaryX, y };
      }
    }

    for (const y of orderedYs) {
      for (let i = 1; i < xList.length; i++) {
        const x = xList[i]!;
        const box = makeBox(x, y, size);
        if (
          fitsInside(box, container) &&
          disjointFrom(box, avoidSelection) &&
          clearsPoint(box, release, cursorPad)
        ) {
          return { x, y };
        }
      }
    }

    return null;
  };

  const tryLateralPlacement = (
    container: SelectionToolbarRect,
    gap: number,
    cursorPad: number,
  ): SelectionToolbarPoint | null => {
    const rightX = Math.ceil(avoidSelection.right + gap);
    const leftX = Math.floor(avoidSelection.left - gap - size.width);
    const orderedXs = preferLeft ? [leftX, rightX] : [rightX, leftX];
    if (release) {
      const rightCursorX = Math.ceil(Math.max(rightX, release.x + cursorPad));
      const leftCursorX = Math.floor(Math.min(leftX, release.x - cursorPad - size.width));
      orderedXs.push(...(preferLeft ? [leftCursorX, rightCursorX] : [rightCursorX, leftCursorX]));
    }

    const yList = buildAxisCandidates(
      preferredSideY,
      container.top,
      container.bottom,
      size.height,
      release?.y,
      cursorPad,
    );

    for (const x of orderedXs) {
      for (const y of yList) {
        const box = makeBox(x, y, size);
        if (
          fitsInside(box, container) &&
          disjointFrom(box, avoidSelection) &&
          clearsPoint(box, release, cursorPad)
        ) {
          return { x, y };
        }
      }
    }

    return null;
  };

  const containers = allowOutsideBounds
    ? [innerContainer, fullClip, windowContainer, fullViewport]
    : [innerContainer, fullClip];

  for (const cursorPad of [CURSOR_CLEARANCE, MIN_CURSOR_CLEARANCE]) {
    for (const container of containers) {
      for (const gap of [TOOLBAR_GAP, 0]) {
        const vertical = tryVerticalPlacement(container, gap, cursorPad);
        if (vertical) return vertical;
      }
      for (const gap of [TOOLBAR_GAP, 0]) {
        const lateral = tryLateralPlacement(container, gap, cursorPad);
        if (lateral) return lateral;
      }
    }
  }

  const fallbackContainers = allowOutsideBounds
    ? [windowContainer, fullViewport]
    : [innerContainer, fullClip];
  const fallbackPreferredY = (container: SelectionToolbarRect) =>
    !release || release.y > (container.top + container.bottom) / 2
      ? container.top
      : Math.max(container.top, container.bottom - size.height);

  for (const cursorPad of [CURSOR_CLEARANCE, MIN_CURSOR_CLEARANCE, 1]) {
    for (const fallbackContainer of fallbackContainers) {
      const fallbackXs = buildAxisCandidates(
        preferredX,
        fallbackContainer.left,
        fallbackContainer.right,
        size.width,
        release?.x,
        cursorPad,
      );
      const fallbackYs = buildAxisCandidates(
        fallbackPreferredY(fallbackContainer),
        fallbackContainer.top,
        fallbackContainer.bottom,
        size.height,
        release?.y,
        cursorPad,
      );
      for (const y of fallbackYs) {
        for (const x of fallbackXs) {
          const box = makeBox(x, y, size);
          if (fitsInside(box, fallbackContainer) && clearsPoint(box, release, cursorPad)) {
            return { x, y };
          }
        }
      }
    }
  }

  const finalContainer = fallbackContainers[fallbackContainers.length - 1]!;
  return {
    x: buildAxisCandidates(
      preferredX,
      finalContainer.left,
      finalContainer.right,
      size.width,
      release?.x,
      1,
    )[0]!,
    y: buildAxisCandidates(
      fallbackPreferredY(finalContainer),
      finalContainer.top,
      finalContainer.bottom,
      size.height,
      release?.y,
      1,
    )[0]!,
  };
}
