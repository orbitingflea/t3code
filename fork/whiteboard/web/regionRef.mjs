// A board link on a page other than the first names it: board://p/<page id without "page:">/r/x,y,w,h.
const REGION_PATTERN = /^(board:\/\/(?:p\/([\w-]+)\/)?r\/)?(-?\d+),(-?\d+),(\d+),(\d+)$/;

/** @param {string} value @param {{ allowBare?: boolean }} [options] */
export function parseBoardRegion(value, options) {
  const match = REGION_PATTERN.exec(value);
  if (!match || (!options?.allowBare && !match[1])) return null;
  return {
    page: match[2],
    x: Number(match[3]),
    y: Number(match[4]),
    w: Number(match[5]),
    h: Number(match[6]),
  };
}
