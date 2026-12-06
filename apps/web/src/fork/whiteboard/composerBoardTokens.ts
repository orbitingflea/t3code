import {
  composerMathRanges,
  type ComposerInlineToken,
  type FindMathRanges,
} from "@t3tools/shared/composerInlineTokens";

const MAX_BOARD_LINK_LABEL_LENGTH = 512;
const BOARD_LINK_TOKEN_REGEX = new RegExp(
  `(^|\\s)\\[((?:\\\\.|&#9[13];|&(?!#9[13];)|[^[\\]\\\\&]){0,${MAX_BOARD_LINK_LABEL_LENGTH}})\\]\\((board://[^)\\s]+)\\)(?=\\s)`,
  "g",
);

export function withWhiteboardComposerTokens(
  text: string,
  inlineTokens: ReadonlyArray<ComposerInlineToken>,
  findMath: FindMathRanges,
): ReadonlyArray<ComposerInlineToken> {
  if (!text.includes("board://")) return inlineTokens;

  const candidates: Array<Extract<ComposerInlineToken, { type: "mention" }>> = [];
  for (const match of text.matchAll(BOARD_LINK_TOKEN_REGEX)) {
    const fullMatch = match[0];
    const prefix = match[1] ?? "";
    const start = (match.index ?? 0) + prefix.length;
    const end = start + fullMatch.length - prefix.length;
    const source = text.slice(start, end);
    candidates.push({ type: "mention", value: source, source, start, end });
  }
  if (candidates.length === 0) return inlineTokens;

  const math = composerMathRanges(text, findMath, [...inlineTokens, ...candidates]);
  const boardTokens = candidates.filter(
    (token) => !math.some((formula) => token.start < formula.end && token.end > formula.start),
  );
  if (boardTokens.length === 0) return inlineTokens;

  const sorted = [...inlineTokens, ...boardTokens].sort(
    (left, right) => left.start - right.start || right.end - left.end,
  );
  const resolved: ComposerInlineToken[] = [];
  let cursor = 0;
  for (const token of sorted) {
    if (token.start < cursor) continue;
    resolved.push(token);
    cursor = token.end;
  }
  return resolved;
}
