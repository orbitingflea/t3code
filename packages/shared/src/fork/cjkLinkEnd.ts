// Each opening bracket is followed by its closing bracket.
const BRACKETS = "（）［］｛｝｟｠｢｣〈〉《》「」『』【】〔〕〖〗〘〙〚〛";
// Connectors such as `〜`, `－` and `＿` join a name.
const CONNECTORS = "〜－＿＃＆･";
// Clause and quote marks are blanked outside balanced brackets by `blankCjkPunctuation`.
const CLAUSE_MARKS = "、。，．：；！？｡､＂＇〝〞〟";
/** CJK brackets, connectors, and marks that may appear inside a link after `blankCjkPunctuation`. */
export const CJK_LINK_CHARS = `${BRACKETS}${CONNECTORS}${CLAUSE_MARKS}`;
/** Letters of scripts that put no space before a quote. `ー` and `ｰ` belong to no single script. */
export const CJK_LETTERS = String.raw`ーｰ\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}`;
const CJK_PUNCTUATION = new RegExp(`[${BRACKETS}${CLAUSE_MARKS}]`, "gu");
const LINK_GOES_ON = /[-./:?#&=_%+~][\p{L}\p{N}]/uy;

function pairBrackets(run: string): {
  readonly closerAt: Map<number, number>;
  readonly positions: Array<number>;
} {
  const closerAt = new Map<number, number>();
  const positions: Array<number> = [];
  const open: { index: number; closer: string }[] = [];
  for (const { 0: char, index } of run.matchAll(CJK_PUNCTUATION)) {
    positions.push(index);
    const bracket = BRACKETS.indexOf(char);
    if (bracket === -1) continue;
    if (bracket % 2 === 0) open.push({ index, closer: BRACKETS[bracket + 1]! });
    else if (open.at(-1)?.closer === char) closerAt.set(open.pop()!.index, index);
  }
  return { closerAt, positions };
}

function blankRun(run: string): string {
  const { closerAt, positions } = pairBrackets(run);
  let prose = "";
  let linkStart = 0;
  let keptUntil = 0;
  let nextForward = run.indexOf("/");
  let nextBack = run.indexOf("\\");
  let nextScheme = run.indexOf("://");
  for (const index of positions) {
    if (index < keptUntil) continue;
    const closer = closerAt.get(index);
    if (closer !== undefined) {
      if (nextForward !== -1 && nextForward < linkStart) nextForward = run.indexOf("/", linkStart);
      if (nextBack !== -1 && nextBack < linkStart) nextBack = run.indexOf("\\", linkStart);
      if ((nextForward !== -1 && nextForward < index) || (nextBack !== -1 && nextBack < index)) {
        if (nextScheme !== -1 && nextScheme < index) nextScheme = run.indexOf("://", index);
        if (nextScheme === -1 || nextScheme + 3 > closer) {
          LINK_GOES_ON.lastIndex = closer + 1;
          if ((index > linkStart && run.charCodeAt(index - 1) > 0x7f) || LINK_GOES_ON.test(run)) {
            keptUntil = closer + 1;
            continue;
          }
        }
      }
    }
    prose += run.slice(linkStart, index) + "\n";
    linkStart = index + 1;
  }
  return prose + run.slice(linkStart);
}

/** Blanks the CJK punctuation that ends a link, keeping offsets, so link patterns stop there. */
export function blankCjkPunctuation(line: string): string {
  return line.search(CJK_PUNCTUATION) === -1 ? line : line.replace(/\S+/gu, blankRun);
}
