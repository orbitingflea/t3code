export const WITHHELD = "[withheld]";
const WEBHOOK_URL_TOKEN =
  /(\/(?:v1\\*\/hooks\\*\/[0-9a-f]{16}|api\\*\/hooks)\\*\/[^/\s"'\\]+\\*\/)(?:[A-Za-z0-9_-]|%[\da-fA-F]{2})+/g;

/**
 * Shows a webhook URL with its last segment withheld, as Settings is where the full URL lives.
 * Tool output can contain JSON-escaped slashes and percent-encoded token bytes.
 */
export const withoutWebhookUrlToken = (text: string): string =>
  text.replace(WEBHOOK_URL_TOKEN, `$1${WITHHELD}`);

const URL_PREFIX_BEFORE_PATH = /[A-Za-z][A-Za-z0-9+.-]*:\\*\/\\*\/[^\s"'<>]+$/;

/**
 * Withholds webhook URL tokens and remaps character offsets so marks never land inside a URL.
 */
export function withoutWebhookUrlTokenWithOffsets(
  text: string,
  offsets: ReadonlyArray<number> | undefined,
): { readonly text: string; readonly offsets: ReadonlyArray<number> | undefined } {
  const matches = [...text.matchAll(WEBHOOK_URL_TOKEN)];
  if (matches.length === 0) return { text, offsets };

  let redacted = "";
  let cursor = 0;
  const spans: Array<{
    readonly urlStart: number;
    readonly matchEnd: number;
    readonly redactedEnd: number;
    readonly delta: number;
  }> = [];
  let cumulativeDelta = 0;

  for (const match of matches) {
    const matchStart = match.index;
    const matchEnd = matchStart + match[0].length;
    const prefix = URL_PREFIX_BEFORE_PATH.exec(text.slice(cursor, matchStart));
    const urlStart = matchStart - (prefix?.[0].length ?? 0);
    const replacement = `${match[1]}${WITHHELD}`;
    redacted += text.slice(cursor, matchStart) + replacement;
    cumulativeDelta += replacement.length - match[0].length;
    spans.push({
      urlStart,
      matchEnd,
      redactedEnd: redacted.length,
      delta: cumulativeDelta,
    });
    cursor = matchEnd;
  }
  redacted += text.slice(cursor);

  if (offsets === undefined) return { text: redacted, offsets };
  const mappedOffsets = offsets.map((offset) => {
    let delta = 0;
    for (const span of spans) {
      if (offset <= span.urlStart) return offset + delta;
      if (offset <= span.matchEnd) return span.redactedEnd;
      delta = span.delta;
    }
    return offset + delta;
  });
  return { text: redacted, offsets: mappedOffsets };
}
