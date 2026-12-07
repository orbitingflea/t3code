const REPOST_MIN_EFFECTIVE_CHARS = 180;
const REPOST_MIN_SHARED = 0.6;
const SHINGLE_CHARS = 6;
const CJK_CHAR_WEIGHT = 3;
const MAX_COMPARISON_CHARS = 24_000;

const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const NON_WORD_CHAR_RE = /[^\p{L}\p{N}]+/gu;

function boundText(text: string): string {
  if (text.length <= MAX_COMPARISON_CHARS) return text;
  const half = Math.floor(MAX_COMPARISON_CHARS / 2);
  return `${text.slice(0, half)}${text.slice(text.length - half)}`;
}

function normalizeForRepost(text: string): string {
  return boundText(text).normalize("NFKC").toLowerCase().replace(NON_WORD_CHAR_RE, "");
}

function effectiveLength(normalized: string): number {
  const cjkCount = normalized.match(CJK_CHAR_RE)?.length ?? 0;
  return normalized.length + cjkCount * (CJK_CHAR_WEIGHT - 1);
}

function shingles(normalized: string): Set<string> {
  const found = new Set<string>();
  for (let start = 0; start + SHINGLE_CHARS <= normalized.length; start += 1) {
    found.add(normalized.slice(start, start + SHINGLE_CHARS));
  }
  return found;
}

/** Return true when `text` is long enough (script-weighted) to check against recent replies. */
export function mayBeRepost(text: string): boolean {
  const normalized = normalizeForRepost(text);
  return (
    normalized.length >= SHINGLE_CHARS && effectiveLength(normalized) >= REPOST_MIN_EFFECTIVE_CHARS
  );
}

/**
 * Return the sent reply that `draft` mostly repeats, or undefined.
 * Picks the reply holding the largest share of `draft`'s character shingles; ties go to the first.
 */
export function findRepostedReply<Reply extends { readonly text: string }>(
  draft: string,
  sent: ReadonlyArray<Reply>,
): Reply | undefined {
  const normalizedDraft = normalizeForRepost(draft);
  if (
    normalizedDraft.length < SHINGLE_CHARS ||
    effectiveLength(normalizedDraft) < REPOST_MIN_EFFECTIVE_CHARS
  ) {
    return undefined;
  }
  const draftShingles = shingles(normalizedDraft);
  let reposted: Reply | undefined;
  let mostShared = Math.ceil(draftShingles.size * REPOST_MIN_SHARED) - 1;
  for (const reply of sent) {
    const replyShingles = shingles(normalizeForRepost(reply.text));
    if (replyShingles.size === 0) continue;
    let shared = 0;
    for (const shingle of draftShingles) {
      if (replyShingles.has(shingle)) shared += 1;
    }
    if (shared > mostShared) {
      mostShared = shared;
      reposted = reply;
    }
  }
  return reposted;
}
