export type CssUrlMapper = (rawUrl: string) => string | null;

const isSpace = (ch: string): boolean =>
  ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";

const isIdentChar = (ch: string): boolean => /[a-zA-Z0-9_-]/.test(ch);

function skipWhitespaceAndComments(css: string, start: number): number {
  let i = start;
  while (i < css.length) {
    if (isSpace(css[i]!)) {
      i += 1;
      continue;
    }
    if (css[i] === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      if (end === -1) return css.length;
      i = end + 2;
      continue;
    }
    break;
  }
  return i;
}

function readQuotedString(css: string, start: number): { value: string; end: number } | null {
  const quote = css[start];
  if (quote !== '"' && quote !== "'") return null;
  let value = "";
  let i = start + 1;
  while (i < css.length) {
    const ch = css[i]!;
    if (ch === "\\") {
      if (i + 1 < css.length) {
        value += css[i + 1]!;
        i += 2;
        continue;
      }
      break;
    }
    if (ch === quote) {
      return { value, end: i + 1 };
    }
    value += ch;
    i += 1;
  }
  return { value, end: i };
}

function formatCssQuotedUrl(url: string): string {
  return `"${url.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function rewriteUrlCall(
  css: string,
  start: number,
  mapUrl: CssUrlMapper,
): { replacement: string; end: number } | null {
  const innerStart = skipWhitespaceAndComments(css, start + 4);
  if (innerStart >= css.length) return null;

  const first = css[innerStart]!;
  if (first === '"' || first === "'") {
    const str = readQuotedString(css, innerStart);
    if (!str) return null;
    const afterStr = skipWhitespaceAndComments(css, str.end);
    if (css[afterStr] !== ")") return null;
    const mapped = mapUrl(str.value);
    return {
      replacement:
        mapped !== null ? `url(${formatCssQuotedUrl(mapped)})` : css.slice(start, afterStr + 1),
      end: afterStr + 1,
    };
  }

  let i = innerStart;
  let raw = "";
  while (i < css.length) {
    const ch = css[i]!;
    if (ch === "\\") {
      if (i + 1 < css.length) {
        raw += css[i + 1]!;
        i += 2;
        continue;
      }
      break;
    }
    if (ch === ")") break;
    raw += ch;
    i += 1;
  }
  if (css[i] !== ")") return null;
  const trimmed = raw.trim();
  const mapped = mapUrl(trimmed);
  return {
    replacement: mapped !== null ? `url(${formatCssQuotedUrl(mapped)})` : css.slice(start, i + 1),
    end: i + 1,
  };
}

function rewriteImageSetCall(
  css: string,
  openParenIndex: number,
  mapUrl: CssUrlMapper,
): { replacement: string; end: number } | null {
  let i = openParenIndex + 1;
  let out = "(";
  let depth = 1;
  while (i < css.length && depth > 0) {
    const ch = css[i]!;
    if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      const next = end === -1 ? css.length : end + 2;
      out += css.slice(i, next);
      i = next;
      continue;
    }
    if (ch === "(") {
      depth += 1;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === ")") {
      depth -= 1;
      out += ch;
      i += 1;
      continue;
    }
    if (
      depth === 1 &&
      (ch === "u" || ch === "U") &&
      css.slice(i, i + 4).toLowerCase() === "url(" &&
      (i === openParenIndex + 1 || !isIdentChar(css[i - 1]!))
    ) {
      const parsed = rewriteUrlCall(css, i, mapUrl);
      if (parsed) {
        out += parsed.replacement;
        i = parsed.end;
        continue;
      }
    }
    if (depth === 1 && (ch === '"' || ch === "'")) {
      const str = readQuotedString(css, i);
      if (str) {
        // Inside image-set(), top-level quoted strings are image URLs unless preceded by `type(`.
        const mapped = mapUrl(str.value);
        out += mapped !== null ? formatCssQuotedUrl(mapped) : css.slice(i, str.end);
        i = str.end;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return { replacement: out, end: i };
}

/**
 * Rewrites `url(...)`, `@import`, and `image-set(...)` references in CSS while
 * skipping comments and unrelated string literals (such as `content: "url(...)"`).
 */
export function rewriteCssUrls(cssText: string, mapUrl: CssUrlMapper): string {
  if (!cssText) return cssText;
  const lowerCheck = cssText.toLowerCase();
  if (
    !lowerCheck.includes("url(") &&
    !lowerCheck.includes("@import") &&
    !lowerCheck.includes("image-set(")
  ) {
    return cssText;
  }

  let out = "";
  let i = 0;
  const len = cssText.length;

  while (i < len) {
    const ch = cssText[i]!;

    if (ch === "/" && cssText[i + 1] === "*") {
      const end = cssText.indexOf("*/", i + 2);
      const next = end === -1 ? len : end + 2;
      out += cssText.slice(i, next);
      i = next;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const str = readQuotedString(cssText, i);
      const next = str ? str.end : i + 1;
      out += cssText.slice(i, next);
      i = next;
      continue;
    }

    if (ch === "@" && cssText.slice(i, i + 7).toLowerCase() === "@import") {
      const afterKw = i + 7;
      if (afterKw < len && !isIdentChar(cssText[afterKw]!)) {
        const targetStart = skipWhitespaceAndComments(cssText, afterKw);
        if (targetStart < len) {
          const tCh = cssText[targetStart]!;
          if (tCh === '"' || tCh === "'") {
            const str = readQuotedString(cssText, targetStart);
            if (str) {
              const mapped = mapUrl(str.value);
              out += cssText.slice(i, targetStart);
              out +=
                mapped !== null ? formatCssQuotedUrl(mapped) : cssText.slice(targetStart, str.end);
              i = str.end;
              continue;
            }
          } else if (cssText.slice(targetStart, targetStart + 4).toLowerCase() === "url(") {
            const parsed = rewriteUrlCall(cssText, targetStart, mapUrl);
            if (parsed) {
              out += cssText.slice(i, targetStart) + parsed.replacement;
              i = parsed.end;
              continue;
            }
          }
        }
      }
    }

    if (
      (ch === "u" || ch === "U") &&
      cssText.slice(i, i + 4).toLowerCase() === "url(" &&
      (i === 0 || !isIdentChar(cssText[i - 1]!))
    ) {
      const parsed = rewriteUrlCall(cssText, i, mapUrl);
      if (parsed) {
        out += parsed.replacement;
        i = parsed.end;
        continue;
      }
    }

    if ((ch === "i" || ch === "I" || ch === "-") && (i === 0 || !isIdentChar(cssText[i - 1]!))) {
      let fnLen = 0;
      if (cssText.slice(i, i + 10).toLowerCase() === "image-set(") {
        fnLen = 9;
      } else if (cssText.slice(i, i + 18).toLowerCase() === "-webkit-image-set(") {
        fnLen = 17;
      }
      if (fnLen > 0) {
        const parsed = rewriteImageSetCall(cssText, i + fnLen, mapUrl);
        if (parsed) {
          out += cssText.slice(i, i + fnLen) + parsed.replacement;
          i = parsed.end;
          continue;
        }
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}
