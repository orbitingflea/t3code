import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";

export const WEB_VSCODE_PREFIX = "/vscode";
export const WEB_VSCODE_PATH = "/vscode/";
export const PORT_PROXY_PREFIX = "/port";
export const BUILTIN_PROXY_STATUS_PATH = "/api/builtin-proxy/status";

const VALID_PORT_SEGMENT = /^[1-9]\d{0,4}$/;
const VSCODE_BARE_PATTERN = /^\/vscode$/i;
const VSCODE_SLASH_PATTERN = /^\/vscode\//i;
const PROXY_AUTH_QUERY_PARAMS = new Set(["wsTicket", "dpop"]);
const OPEN_IN_EDITOR_PATH = "/__open-in-editor";

type PortProxyRoute =
  | { readonly _tag: "InvalidPort" }
  | { readonly _tag: "RedirectSlash"; readonly port: number; readonly location: string }
  | {
      readonly _tag: "Proxy";
      readonly port: number;
      readonly upstreamPath: string;
      readonly search: string;
    };

type VscodeProxyRoute =
  | { readonly _tag: "NotMatched" }
  | { readonly _tag: "RedirectSlash"; readonly location: string }
  | { readonly _tag: "Proxy"; readonly upstreamPath: string; readonly search: string };

type LoopbackHttpUpstream =
  | { readonly _tag: "Unset" }
  | { readonly _tag: "Invalid"; readonly raw: string }
  | { readonly _tag: "Valid"; readonly baseUrl: string };

export function splitRawUrl(rawUrl: string): {
  readonly rawPath: string;
  readonly rawSearch: string;
} {
  const queryIndex = rawUrl.indexOf("?");
  if (queryIndex === -1) {
    return { rawPath: rawUrl, rawSearch: "" };
  }
  return {
    rawPath: rawUrl.slice(0, queryIndex),
    rawSearch: rawUrl.slice(queryIndex),
  };
}

export function stripProxyTicketFromSearch(rawSearch: string): string {
  if (rawSearch.length === 0 || rawSearch === "?") return "";
  const params = new URLSearchParams(rawSearch.slice(1));
  let stripped = false;
  for (const name of PROXY_AUTH_QUERY_PARAMS) {
    if (params.has(name)) {
      params.delete(name);
      stripped = true;
    }
  }
  if (!stripped) return rawSearch;
  return params.size > 0 ? `?${params.toString()}` : "";
}

export function parseValidPort(raw: string): number | null {
  if (!VALID_PORT_SEGMENT.test(raw)) return null;
  const port = Number(raw);
  return port >= 1 && port <= 65_535 ? port : null;
}

export function parseBlockedPorts(raw: string | undefined): ReadonlySet<number> {
  if (!raw) return new Set();
  const blocked = new Set<number>();
  for (const token of raw.split(/[\s,]+/)) {
    const port = parseValidPort(token);
    if (port !== null) blocked.add(port);
  }
  return blocked;
}

export function parsePortProxyRequest(rawUrl: string): PortProxyRoute {
  const { rawPath, rawSearch } = splitRawUrl(rawUrl);
  const prefixWithSlash = `${PORT_PROXY_PREFIX}/`;
  if (!rawPath.startsWith(prefixWithSlash)) {
    return { _tag: "InvalidPort" };
  }
  const rest = rawPath.slice(prefixWithSlash.length);
  const slashIndex = rest.indexOf("/");
  const portSegment = slashIndex === -1 ? rest : rest.slice(0, slashIndex);
  const port = parseValidPort(portSegment);
  if (port === null) {
    return { _tag: "InvalidPort" };
  }
  if (slashIndex === -1) {
    return {
      _tag: "RedirectSlash",
      port,
      location: `${PORT_PROXY_PREFIX}/${port}/${rawSearch}`,
    };
  }
  return {
    _tag: "Proxy",
    port,
    upstreamPath: rest.slice(slashIndex),
    search: rawSearch,
  };
}

function safeDecodePercent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value.replace(/(?:%[0-9a-fA-F]{2})+/g, (match) => {
      try {
        return decodeURIComponent(match);
      } catch {
        return match;
      }
    });
  }
}

function normalizePosixPath(rawPath: string): string {
  const stack: Array<string> = [];
  for (const segment of rawPath.replaceAll("\\", "/").split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      stack.pop();
    } else {
      stack.push(segment);
    }
  }
  return `/${stack.join("/")}`;
}

function matchesOpenInEditor(normalizedPath: string): boolean {
  const lower = normalizedPath.toLowerCase();
  return lower === OPEN_IN_EDITOR_PATH || lower.startsWith(`${OPEN_IN_EDITOR_PATH}/`);
}

export function isBlockedPortProxyPath(upstreamPath: string): boolean {
  let candidate = upstreamPath;
  for (let pass = 0; pass < 3; pass += 1) {
    if (matchesOpenInEditor(normalizePosixPath(candidate))) {
      return true;
    }
    const decoded = safeDecodePercent(candidate);
    if (decoded === candidate) break;
    candidate = decoded;
  }
  return matchesOpenInEditor(normalizePosixPath(candidate));
}

export function parseVscodeRequest(rawUrl: string): VscodeProxyRoute {
  const { rawPath, rawSearch } = splitRawUrl(rawUrl);
  if (VSCODE_BARE_PATTERN.test(rawPath)) {
    return {
      _tag: "RedirectSlash",
      location: `${WEB_VSCODE_PATH}${rawSearch}`,
    };
  }
  if (VSCODE_SLASH_PATTERN.test(rawPath)) {
    return {
      _tag: "Proxy",
      upstreamPath: rawPath.slice(WEB_VSCODE_PREFIX.length),
      search: rawSearch,
    };
  }
  return { _tag: "NotMatched" };
}

export function parseLoopbackHttpUpstream(raw: string | undefined): LoopbackHttpUpstream {
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length === 0) {
    return { _tag: "Unset" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { _tag: "Invalid", raw: trimmed };
  }
  if (
    parsed.protocol !== "http:" ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0 ||
    !isLocalLoopbackHost(parsed.hostname)
  ) {
    return { _tag: "Invalid", raw: trimmed };
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  return {
    _tag: "Valid",
    baseUrl: `${parsed.origin}${normalizedPath}`,
  };
}

function hasMountPrefix(pathname: string, mountPrefix: string): boolean {
  const lowerMount = mountPrefix.toLowerCase();
  const lowerPath = pathname.toLowerCase();
  return lowerPath === lowerMount || lowerPath.startsWith(`${lowerMount}/`);
}

export function shouldProxyOptions(
  path: string,
  headers: Readonly<Record<string, string | undefined>>,
): boolean {
  const browserPreflight =
    headers.origin !== undefined &&
    headers["access-control-request-method"] !== undefined &&
    headers.authorization === undefined &&
    headers.cookie === undefined;
  return (
    !browserPreflight &&
    (hasMountPrefix(path, PORT_PROXY_PREFIX) || hasMountPrefix(path, WEB_VSCODE_PREFIX))
  );
}

export function rewriteRedirectLocation(
  location: string,
  upstreamOrigin: string,
  mountPrefix: string,
): string {
  if (location.startsWith("/") && !location.startsWith("//")) {
    return hasMountPrefix(location, mountPrefix) ? location : `${mountPrefix}${location}`;
  }
  try {
    const parsed = new URL(location);
    if (parsed.origin !== upstreamOrigin) {
      return location;
    }
    const rewrittenPath = hasMountPrefix(parsed.pathname, mountPrefix)
      ? parsed.pathname
      : `${mountPrefix}${parsed.pathname}`;
    return `${rewrittenPath}${parsed.search}${parsed.hash}`;
  } catch {
    return location;
  }
}
