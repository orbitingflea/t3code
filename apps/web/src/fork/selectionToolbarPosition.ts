const TOOLBAR_GAP = 6;
const TOOLBAR_MARGIN = 8;
const CURSOR_CLEARANCE = 8;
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
  readonly outerBounds?: SelectionToolbarRect;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly selection: {
    readonly top: number;
    readonly bottom: number;
    readonly left?: number;
    readonly right?: number;
  };
  readonly anchorLeft: number;
  readonly release?: SelectionToolbarPoint | null;
  readonly touchClearance?: number;
  readonly size: { readonly width: number; readonly height: number };
  readonly allowOutsideBounds?: boolean;
}

function clamp(value: number, min: number, max: number): number {
  return min >= max ? min : Math.max(min, Math.min(value, max));
}

function clipToViewport(
  rect: SelectionToolbarRect,
  viewport: { readonly width: number; readonly height: number },
): SelectionToolbarRect {
  return {
    left: Math.max(rect.left, 0),
    right: Math.min(rect.right, viewport.width),
    top: Math.max(rect.top, 0),
    bottom: Math.min(rect.bottom, viewport.height),
  };
}

function chooseHorizontalX(preferredX: number, space: SelectionToolbarRect, width: number): number {
  const paddedMin = Math.ceil(space.left + TOOLBAR_MARGIN);
  const paddedMax = Math.floor(space.right - TOOLBAR_MARGIN - width);
  if (paddedMax >= paddedMin) {
    return Math.round(clamp(preferredX, paddedMin, paddedMax));
  }
  const min = Math.floor(space.left);
  const max = Math.max(min, Math.floor(space.right - width));
  return Math.round(clamp(preferredX, min, max));
}

/**
 * Places a selection toolbar near the pointer release point without covering the release
 * coordinate or visible selected text.
 */
export function resolveNonOverlappingSelectionToolbarPosition(
  options: SelectionToolbarPositionInput,
): SelectionToolbarPoint {
  const {
    bounds,
    viewport,
    selection,
    anchorLeft,
    release,
    touchClearance = 0,
    allowOutsideBounds = false,
  } = options;
  const width = Math.ceil(options.size.width);
  const height = Math.ceil(options.size.height);

  const clip = clipToViewport(bounds, viewport);
  const container = options.outerBounds
    ? clipToViewport(options.outerBounds, viewport)
    : allowOutsideBounds
      ? { left: 0, top: 0, right: viewport.width, bottom: viewport.height }
      : clip;

  const avoid: SelectionToolbarRect = {
    left: Math.floor(Math.max(selection.left ?? clip.left, clip.left)),
    right: Math.ceil(Math.min(selection.right ?? clip.right, clip.right)),
    top: Math.floor(Math.max(selection.top, clip.top)),
    bottom: Math.ceil(Math.min(selection.bottom, clip.bottom)),
  };

  const preferredX = release ? release.x - width / 2 : anchorLeft;
  const preferBelow =
    touchClearance > 0 ||
    (Boolean(release) &&
      (release!.y > avoid.bottom ||
        (avoid.bottom - avoid.top > MULTILINE_PREFER_BELOW_HEIGHT &&
          release!.y > (avoid.top + avoid.bottom) / 2)));

  const aboveY = Math.floor(
    Math.min(avoid.top - TOOLBAR_GAP, release ? release.y - CURSOR_CLEARANCE : Infinity) - height,
  );
  const belowY = Math.ceil(
    Math.max(
      avoid.bottom + touchClearance + TOOLBAR_GAP,
      release ? release.y + CURSOR_CLEARANCE : -Infinity,
    ),
  );

  const verticalSpaces: ReadonlyArray<{ space: SelectionToolbarRect; margin: number }> = [
    { space: clip, margin: TOOLBAR_MARGIN },
    ...(container !== clip ? [{ space: container, margin: TOOLBAR_MARGIN }] : []),
    { space: container, margin: 0 },
  ];

  for (const { space, margin } of verticalSpaces) {
    const minY = Math.ceil(space.top + margin);
    const maxY = Math.floor(space.bottom - margin - height);
    if (minY > maxY) continue;
    const aboveBetweenLo = release
      ? Math.max(minY, Math.ceil(release.y + CURSOR_CLEARANCE))
      : Infinity;
    const aboveBetweenHi = Math.min(maxY, Math.floor(avoid.top - TOOLBAR_GAP - height));
    const aboveBetweenY =
      release && release.y < avoid.top && aboveBetweenLo <= aboveBetweenHi ? aboveBetweenLo : null;

    const belowBetweenLo = Math.max(minY, Math.ceil(avoid.bottom + touchClearance + TOOLBAR_GAP));
    const belowBetweenHi = release
      ? Math.min(maxY, Math.floor(release.y - CURSOR_CLEARANCE - height))
      : -Infinity;
    const belowBetweenY =
      release && release.y > avoid.bottom && belowBetweenLo <= belowBetweenHi
        ? belowBetweenHi
        : null;

    const aboveCandidates = aboveBetweenY !== null ? [aboveY, aboveBetweenY] : [aboveY];
    const belowCandidates = belowBetweenY !== null ? [belowY, belowBetweenY] : [belowY];
    const yOrder = preferBelow
      ? [...belowCandidates, ...aboveCandidates]
      : [...aboveCandidates, ...belowCandidates];

    for (const y of yOrder) {
      if (y >= minY && y <= maxY) {
        return { x: chooseHorizontalX(preferredX, space, width), y };
      }
    }
  }

  const rightX = Math.ceil(
    Math.max(avoid.right + TOOLBAR_GAP, release ? release.x + CURSOR_CLEARANCE : -Infinity),
  );
  const leftX = Math.floor(
    Math.min(avoid.left - TOOLBAR_GAP, release ? release.x - CURSOR_CLEARANCE : Infinity) - width,
  );
  const preferLeft = Boolean(release) && release!.x < (avoid.left + avoid.right) / 2;
  const xOrder = preferLeft ? [leftX, rightX] : [rightX, leftX];
  const minSideX = Math.floor(container.left);
  const maxSideX = Math.floor(container.right - width);

  for (const x of xOrder) {
    if (x >= minSideX && x <= maxSideX) {
      const minY = Math.ceil(container.top + TOOLBAR_MARGIN);
      const maxY = Math.floor(container.bottom - TOOLBAR_MARGIN - height);
      const y =
        maxY >= minY
          ? Math.round(clamp(release ? release.y - height / 2 : avoid.top, minY, maxY))
          : Math.round(
              clamp(
                release ? release.y - height / 2 : avoid.top,
                Math.floor(container.top),
                Math.max(Math.floor(container.top), Math.floor(container.bottom - height)),
              ),
            );
      return { x, y };
    }
  }

  const topPaddedY = Math.ceil(container.top + TOOLBAR_MARGIN);
  const bottomPaddedY = Math.max(
    topPaddedY,
    Math.floor(container.bottom - TOOLBAR_MARGIN - height),
  );
  const preferTopFallback = !release || release.y > (container.top + container.bottom) / 2;
  const fallbackYCandidates = preferTopFallback
    ? [topPaddedY, Math.floor(container.top), bottomPaddedY, Math.floor(container.bottom - height)]
    : [bottomPaddedY, Math.floor(container.bottom - height), topPaddedY, Math.floor(container.top)];
  const x = chooseHorizontalX(preferredX, container, width);
  const inBoundsFallbackYs = fallbackYCandidates.filter(
    (y) => y >= Math.floor(container.top) && y + height <= Math.ceil(container.bottom),
  );

  for (const y of inBoundsFallbackYs) {
    if (!release || release.y <= y - 2 || release.y >= y + height + 2) {
      return { x, y };
    }
  }

  const fallbackY =
    inBoundsFallbackYs[0] ??
    Math.round(
      clamp(
        fallbackYCandidates[0]!,
        Math.floor(container.top),
        Math.max(Math.floor(container.top), Math.floor(container.bottom - height)),
      ),
    );

  if (release) {
    const paddedMinX = Math.ceil(container.left + TOOLBAR_MARGIN);
    const paddedMaxX = Math.floor(container.right - TOOLBAR_MARGIN - width);
    const unpaddedMinX = Math.floor(container.left);
    const unpaddedMaxX = Math.floor(container.right - width);
    const horizontalSpaces: ReadonlyArray<readonly [number, number]> = [
      ...(paddedMaxX >= paddedMinX ? [[paddedMinX, paddedMaxX] as const] : []),
      [unpaddedMinX, unpaddedMaxX] as const,
    ];
    for (const clearance of [CURSOR_CLEARANCE, 2]) {
      const rightClearX = Math.ceil(release.x + clearance);
      const leftClearX = Math.floor(release.x - clearance - width);
      const candidateXs = preferLeft ? [leftClearX, rightClearX] : [rightClearX, leftClearX];
      for (const [minX, maxX] of horizontalSpaces) {
        for (const candidateX of candidateXs) {
          if (candidateX >= minX && candidateX <= maxX) {
            return { x: candidateX, y: fallbackY };
          }
        }
      }
    }
  }

  return { x, y: fallbackY };
}
