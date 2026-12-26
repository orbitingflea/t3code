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
const LINK_GOES_ON = /^[-./:?#&=_%+~][\p{L}\p{N}]/u;

function pairBrackets(run: string): Map<number, number> {
  const closerAt = new Map<number, number>();
  const open: { index: number; closer: string }[] = [];
  for (const { 0: char, index } of run.matchAll(CJK_PUNCTUATION)) {
    const bracket = BRACKETS.indexOf(char);
    if (bracket === -1) continue;
    if (bracket % 2 === 0) open.push({ index, closer: BRACKETS[bracket + 1]! });
    else {
      for (let i = open.length - 1; i >= 0; i -= 1) {
        if (open[i]!.closer === char) {
          closerAt.set(open[i]!.index, index);
          open.length = i;
          break;
        }
      }
    }
  }
  return closerAt;
}

// `报告（最终版）.md` and `苹果（消歧义）` are names, but `https://example.com/x（已合并）` ends in prose.
const bracketsInName = (link: string, inside: string, after: string) =>
  /[\\/]/.test(link) &&
  !inside.includes("://") &&
  (/\P{ASCII}$/u.test(link) || LINK_GOES_ON.test(after));

function blankRun(run: string): string {
  const closerAt = pairBrackets(run);
  let prose = "";
  let linkStart = 0;
  let keptUntil = 0;
  for (const { index } of run.matchAll(CJK_PUNCTUATION)) {
    if (index < keptUntil) continue;
    const closer = closerAt.get(index);
    if (
      closer !== undefined &&
      bracketsInName(run.slice(linkStart, index), run.slice(index, closer), run.slice(closer + 1))
    ) {
      keptUntil = closer + 1;
      continue;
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
