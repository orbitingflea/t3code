// oxlint-disable-next-line effecttsgo/node-builtin-import -- Raw loopback HTTP forwarding for CDP Fetch interception.
import * as NodeHttp from "node:http";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import type { Browser, BrowserContext, CDPSession, Page } from "playwright-core";

import * as ServerConfig from "../config.ts";
import {
  isBlockedPortProxyPath,
  parseBlockedPorts,
  parseLoopbackHttpUpstream,
  parseValidPort,
  PORT_PROXY_PREFIX,
} from "./builtinProxy/proxyPolicy.ts";

export const SERVER_BROWSER_LOOPBACK_ROUTES_ENV = "T3CODE_SERVER_BROWSER_LOOPBACK_ROUTES";

const UPSTREAM_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const OPEN_IN_EDITOR_PATH = "/__open-in-editor";
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
const FORBIDDEN_BODY_BASE64 = Buffer.from("Forbidden").toString("base64");
const FORBIDDEN_HEADERS: ReadonlyArray<{ readonly name: string; readonly value: string }> = [
  { name: "content-type", value: "text/plain; charset=utf-8" },
  { name: "cache-control", value: "no-store" },
];

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "accept-encoding",
]);

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export interface LoopbackRouteRule {
  readonly origins: ReadonlySet<string>;
  readonly prefixes: ReadonlyArray<string>;
  readonly upstream: string;
  readonly upstreamOrigin: string;
  readonly blockedPorts: ReadonlySet<number>;
}

export type LoopbackRouteMatch =
  | { readonly _tag: "Bypass" }
  | { readonly _tag: "Forbidden"; readonly reason: string }
  | {
      readonly _tag: "Forward";
      readonly rule: LoopbackRouteRule;
      readonly targetUrl: string;
      readonly publicOrigin: string;
      readonly publicHost: string;
      readonly publicProtocol: string;
    };

export interface LoopbackRouteRequestContext {
  readonly method?: string;
  readonly secFetchSite?: string | undefined;
  readonly secFetchDest?: string | undefined;
  readonly origin?: string | undefined;
  readonly referer?: string | undefined;
  readonly pageUrl?: string | undefined;
  readonly isTopLevelDocument?: boolean | undefined;
}

export interface LoopbackRouter {
  readonly rules: ReadonlyArray<LoopbackRouteRule>;
  readonly install: (context: BrowserContext, page: Page) => Promise<void>;
}

export interface ForwardedHeader {
  readonly name: string;
  readonly value: string;
}

export interface ForwardedLoopbackResponse {
  readonly status: number;
  readonly headers: ReadonlyArray<ForwardedHeader>;
  readonly body: Buffer;
}

type CdpErrorReason = "Failed" | "Aborted" | "TimedOut" | "ConnectionReset" | "ConnectionRefused";

interface CdpFetchRequestPausedEvent {
  readonly requestId: string;
  readonly frameId?: string;
  readonly resourceType?: string;
  readonly request: {
    readonly url: string;
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly postData?: string;
    readonly postDataEntries?: ReadonlyArray<{ readonly bytes?: string }>;
  };
}

interface CdpFrameTreeNode {
  readonly frame?: {
    readonly id?: string;
    readonly url?: string;
  };
  readonly childFrames?: ReadonlyArray<CdpFrameTreeNode>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseOrigin = (raw: unknown): string | null => {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const parsed = URL.parse(trimmed);
  if (
    parsed === null ||
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.pathname !== "/" ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    return null;
  }
  return parsed.origin;
};

const parsePrefix = (raw: unknown): string | null => {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || /[?#\\%\x00-\x1f\x7f]/.test(trimmed)) return null;
  const stripped = trimmed.replace(/\/+$/, "");
  if (stripped.length === 0) return null;
  const segments = stripped.slice(1).split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return null;
  }
  return stripped;
};

const parseBlockedPortEntry = (raw: unknown): number | null => {
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw >= 1 && raw <= 65_535 ? raw : null;
  }
  if (typeof raw === "string") {
    return parseValidPort(raw.trim());
  }
  return null;
};

export function parseLoopbackRouteRules(
  raw: string | undefined,
  options?: {
    readonly blockedPorts?: ReadonlySet<number>;
    readonly serverPort?: number;
  },
): { readonly rules: ReadonlyArray<LoopbackRouteRule>; readonly warnings: ReadonlyArray<string> } {
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length === 0) return { rules: [], warnings: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      rules: [],
      warnings: [`${SERVER_BROWSER_LOOPBACK_ROUTES_ENV} is not valid JSON; ignoring.`],
    };
  }
  if (!Array.isArray(parsed)) {
    return {
      rules: [],
      warnings: [`${SERVER_BROWSER_LOOPBACK_ROUTES_ENV} must be a JSON array; ignoring.`],
    };
  }
  const rules: Array<LoopbackRouteRule> = [];
  const warnings: Array<string> = [];
  for (const [index, entry] of parsed.entries()) {
    if (!isRecord(entry)) {
      warnings.push(`Ignoring non-object loopback route at index ${index}.`);
      continue;
    }
    const rawOrigins = Array.isArray(entry.origins) ? entry.origins : null;
    const origins = new Set<string>();
    let validOrigins = rawOrigins !== null && rawOrigins.length > 0;
    if (rawOrigins !== null) {
      for (const candidate of rawOrigins) {
        const origin = parseOrigin(candidate);
        if (origin === null) {
          validOrigins = false;
          break;
        }
        origins.add(origin);
      }
    }
    if (!validOrigins || origins.size === 0) {
      warnings.push(`Ignoring loopback route at index ${index}: invalid origins.`);
      continue;
    }

    const rawPrefixes = Array.isArray(entry.prefixes) ? entry.prefixes : null;
    const prefixSet = new Set<string>();
    let validPrefixes = rawPrefixes !== null && rawPrefixes.length > 0;
    if (rawPrefixes !== null) {
      for (const candidate of rawPrefixes) {
        const prefix = parsePrefix(candidate);
        if (prefix === null) {
          validPrefixes = false;
          break;
        }
        prefixSet.add(prefix);
      }
    }
    if (!validPrefixes || prefixSet.size === 0) {
      warnings.push(`Ignoring loopback route at index ${index}: invalid prefixes.`);
      continue;
    }

    const upstream =
      typeof entry.upstream === "string" ? parseLoopbackHttpUpstream(entry.upstream) : null;
    if (upstream === null || upstream._tag !== "Valid") {
      warnings.push(
        `Ignoring loopback route at index ${index}: upstream must be loopback http://.`,
      );
      continue;
    }
    const upstreamUrl = new URL(upstream.baseUrl);
    const upstreamPort = upstreamUrl.port.length > 0 ? Number(upstreamUrl.port) : 80;

    const blockedPorts = new Set<number>([upstreamPort, ...(options?.blockedPorts ?? [])]);
    if (options?.serverPort !== undefined && options.serverPort > 0) {
      blockedPorts.add(options.serverPort);
    }
    if (entry.blockedPorts !== undefined) {
      if (!Array.isArray(entry.blockedPorts)) {
        warnings.push(`Ignoring loopback route at index ${index}: blockedPorts must be an array.`);
        continue;
      }
      let validBlockedPorts = true;
      for (const candidate of entry.blockedPorts) {
        const port = parseBlockedPortEntry(candidate);
        if (port === null) {
          validBlockedPorts = false;
          break;
        }
        blockedPorts.add(port);
      }
      if (!validBlockedPorts) {
        warnings.push(`Ignoring loopback route at index ${index}: invalid blockedPorts entry.`);
        continue;
      }
    }

    rules.push({
      origins,
      prefixes: [...prefixSet],
      upstream: upstream.baseUrl,
      upstreamOrigin: upstreamUrl.origin,
      blockedPorts,
    });
  }
  return { rules, warnings };
}

const safeDecodePercent = (value: string): string => {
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
};

const normalizePosixPath = (rawPath: string): string => {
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
};

const matchesPrefix = (pathname: string, prefix: string): boolean =>
  pathname === prefix || pathname.startsWith(`${prefix}/`);

const matchesAnyPrefix = (pathname: string, prefixes: ReadonlyArray<string>): boolean =>
  prefixes.some((prefix) => matchesPrefix(pathname, prefix));

const matchesOpenInEditor = (normalizedPath: string): boolean => {
  const lower = normalizedPath.toLowerCase();
  return lower === OPEN_IN_EDITOR_PATH || lower.startsWith(`${OPEN_IN_EDITOR_PATH}/`);
};

const checkNormalizedPortPath = (
  normalizedPath: string,
  blockedPorts: ReadonlySet<number>,
): string | null => {
  const prefixWithSlash = `${PORT_PROXY_PREFIX}/`;
  if (!normalizedPath.startsWith(prefixWithSlash)) return null;
  const rest = normalizedPath.slice(prefixWithSlash.length);
  const slashIndex = rest.indexOf("/");
  const portSegment = slashIndex === -1 ? rest : rest.slice(0, slashIndex);
  const parsedPort = parseValidPort(portSegment);
  if (parsedPort !== null && blockedPorts.has(parsedPort)) {
    return "blocked_port";
  }
  if (/^\d+$/.test(portSegment) && blockedPorts.has(Number(portSegment))) {
    return "blocked_port";
  }
  const upstreamPath = slashIndex === -1 ? "/" : rest.slice(slashIndex);
  if (isBlockedPortProxyPath(upstreamPath)) {
    return "blocked_path";
  }
  return null;
};

const checkRuleSecurity = (rule: LoopbackRouteRule, rawPathname: string): string | null => {
  let candidate = rawPathname;
  for (let pass = 0; pass <= 3; pass += 1) {
    if (candidate.includes("\0")) return "invalid_path";
    const normalized = normalizePosixPath(candidate);
    if (!matchesAnyPrefix(normalized, rule.prefixes)) {
      return "path_outside_prefix";
    }
    if (matchesOpenInEditor(normalized)) {
      return "blocked_path";
    }
    const portReason = checkNormalizedPortPath(normalized, rule.blockedPorts);
    if (portReason !== null) {
      return portReason;
    }
    const decoded = safeDecodePercent(candidate);
    if (decoded === candidate) break;
    candidate = decoded;
  }
  return null;
};

const parseHttpOrigin = (raw: string): string | null => {
  const parsed = URL.parse(raw);
  if (parsed === null || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    return null;
  }
  return parsed.origin;
};

const isCrossSiteLoopbackRequest = (
  targetOrigin: string,
  context?: LoopbackRouteRequestContext,
): boolean => {
  if (context?.secFetchSite !== undefined) {
    return context.secFetchSite.toLowerCase() === "cross-site";
  }
  const rawOrigin = context?.origin?.trim();
  if (rawOrigin !== undefined && rawOrigin.length > 0) {
    if (rawOrigin.toLowerCase() === "null") return true;
    const origin = parseHttpOrigin(rawOrigin);
    return origin === null || origin !== targetOrigin;
  }
  const rawReferer = context?.referer?.trim();
  if (rawReferer !== undefined && rawReferer.length > 0) {
    const refererOrigin = parseHttpOrigin(rawReferer);
    return refererOrigin === null || refererOrigin !== targetOrigin;
  }
  const rawPageUrl = context?.pageUrl?.trim();
  if (rawPageUrl !== undefined && rawPageUrl.length > 0) {
    if (rawPageUrl === "about:blank") {
      return context?.isTopLevelDocument === false;
    }
    const pageOrigin = parseHttpOrigin(rawPageUrl);
    return pageOrigin === null || pageOrigin !== targetOrigin;
  }
  return false;
};

const isBlockedCrossSiteRequest = (
  targetOrigin: string,
  context?: LoopbackRouteRequestContext,
): boolean => {
  if (!isCrossSiteLoopbackRequest(targetOrigin, context)) return false;
  const method = context?.method?.toUpperCase() ?? "GET";
  const isReadMethod = method === "GET" || method === "HEAD";
  const isTopLevelDocument =
    context?.secFetchDest !== undefined
      ? context.secFetchDest.toLowerCase() === "document"
      : context?.isTopLevelDocument === true;
  return !(isTopLevelDocument && isReadMethod);
};

export function matchLoopbackRoute(
  rules: ReadonlyArray<LoopbackRouteRule>,
  rawUrl: string,
  context?: LoopbackRouteRequestContext,
): LoopbackRouteMatch {
  const parsed = URL.parse(rawUrl);
  if (parsed === null || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    return { _tag: "Bypass" };
  }
  const rule = rules.find(
    (candidate) =>
      candidate.origins.has(parsed.origin) && matchesAnyPrefix(parsed.pathname, candidate.prefixes),
  );
  if (rule === undefined) return { _tag: "Bypass" };
  if (isBlockedCrossSiteRequest(parsed.origin, context)) {
    return { _tag: "Forbidden", reason: "cross_site" };
  }
  const securityFailure = checkRuleSecurity(rule, parsed.pathname);
  if (securityFailure !== null) {
    return { _tag: "Forbidden", reason: securityFailure };
  }
  return {
    _tag: "Forward",
    rule,
    targetUrl: `${rule.upstream}${parsed.pathname}${parsed.search}`,
    publicOrigin: parsed.origin,
    publicHost: parsed.host,
    publicProtocol: parsed.protocol.slice(0, -1),
  };
}

export function rewriteLoopbackRedirectLocation(
  location: string,
  upstreamOrigin: string,
  publicOrigin: string,
): string {
  if (location.startsWith("/") && !location.startsWith("//")) return location;
  const parsed = URL.parse(location);
  if (parsed === null || parsed.origin !== upstreamOrigin) return location;
  return `${publicOrigin}${parsed.pathname}${parsed.search}${parsed.hash}`;
}

const connectionHeaderTokens = (headerValue: string | undefined): ReadonlySet<string> => {
  if (!headerValue) return new Set();
  const tokens = new Set<string>();
  for (const token of headerValue.split(",")) {
    const normalized = token.trim().toLowerCase();
    if (normalized.length > 0) tokens.add(normalized);
  }
  return tokens;
};

const mapCdpErrorReason = (cause: unknown): CdpErrorReason => {
  const code =
    typeof cause === "object" && cause !== null && "code" in cause ? String(cause.code) : "";
  if (code === "ECONNREFUSED") return "ConnectionRefused";
  if (code === "ECONNRESET" || code === "EPIPE") return "ConnectionReset";
  if (code === "ETIMEDOUT" || code === "ERR_LOOPBACK_TIMEOUT") return "TimedOut";
  return "Failed";
};

const lowercaseHeaders = (headers: Record<string, string>): Record<string, string> => {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    result[name.toLowerCase()] = value;
  }
  return result;
};

const readCdpPostBody = (request: CdpFetchRequestPausedEvent["request"]): Buffer | null => {
  if (Array.isArray(request.postDataEntries) && request.postDataEntries.length > 0) {
    const buffers: Array<Buffer> = [];
    for (const entry of request.postDataEntries) {
      if (typeof entry.bytes === "string") buffers.push(Buffer.from(entry.bytes, "base64"));
    }
    if (buffers.length > 0) return Buffer.concat(buffers);
  }
  if (typeof request.postData === "string" && request.postData.length > 0) {
    return Buffer.from(request.postData, "utf8");
  }
  return null;
};

const readContextCookieHeader = async (
  context: BrowserContext,
  requestUrl: string,
  crossSite: boolean,
): Promise<string | undefined> => {
  if (typeof context.cookies !== "function") return undefined;
  const cookies = await context.cookies([requestUrl]).catch(() => []);
  const pairs = cookies
    .filter((cookie) => !crossSite || cookie.sameSite !== "Strict")
    .map((cookie) => `${cookie.name}=${cookie.value}`);
  return pairs.length > 0 ? pairs.join("; ") : undefined;
};

const buildForwardedRequestHeaders = (
  sourceHeaders: Record<string, string>,
  options: {
    readonly publicHost: string;
    readonly publicProtocol: string;
    readonly cookieHeader: string | undefined;
    readonly bodyLength: number;
  },
): Record<string, string> => {
  const dynamicHopByHop = connectionHeaderTokens(sourceHeaders.connection);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(sourceHeaders)) {
    if (name.startsWith(":") || HOP_BY_HOP_REQUEST_HEADERS.has(name) || dynamicHopByHop.has(name)) {
      continue;
    }
    headers[name] = value;
  }
  headers["accept-encoding"] = "identity";
  headers["x-forwarded-host"] ??= options.publicHost;
  headers["x-forwarded-proto"] ??= options.publicProtocol;
  if (headers.cookie === undefined && options.cookieHeader !== undefined) {
    headers.cookie = options.cookieHeader;
  }
  if (options.bodyLength > 0) {
    headers["content-length"] = String(options.bodyLength);
  }
  return headers;
};

const buildFulfillHeaders = (
  response: NodeHttp.IncomingMessage,
  options: {
    readonly method: string;
    readonly status: number;
    readonly upstreamOrigin: string;
    readonly publicOrigin: string;
    readonly bodyLength: number;
  },
): ReadonlyArray<ForwardedHeader> => {
  const connectionValue = Array.isArray(response.headers.connection)
    ? response.headers.connection.join(",")
    : response.headers.connection;
  const dynamicHopByHop = connectionHeaderTokens(connectionValue);
  const headers: Array<ForwardedHeader> = [];
  for (const [name, value] of Object.entries(response.headers)) {
    const lower = name.toLowerCase();
    if (
      value === undefined ||
      HOP_BY_HOP_RESPONSE_HEADERS.has(lower) ||
      dynamicHopByHop.has(lower) ||
      (lower === "content-length" &&
        options.method !== "HEAD" &&
        !NULL_BODY_STATUSES.has(options.status))
    ) {
      continue;
    }
    if (lower === "set-cookie") {
      const cookies = Array.isArray(value) ? value : [value];
      for (const cookie of cookies) {
        headers.push({ name: "set-cookie", value: cookie });
      }
      continue;
    }
    const joined = Array.isArray(value) ? value.join(", ") : value;
    if (lower === "location" && options.status >= 300 && options.status < 400) {
      headers.push({
        name: "location",
        value: rewriteLoopbackRedirectLocation(
          joined,
          options.upstreamOrigin,
          options.publicOrigin,
        ),
      });
      continue;
    }
    headers.push({ name: lower, value: joined });
  }
  if (options.method !== "HEAD" && !NULL_BODY_STATUSES.has(options.status)) {
    headers.push({ name: "content-length", value: String(options.bodyLength) });
  }
  return headers;
};

export function forwardLoopbackHttpRequest(options: {
  readonly targetUrl: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: Buffer | null;
  readonly upstreamOrigin: string;
  readonly publicOrigin: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly activeRequests?: Set<NodeHttp.ClientRequest>;
}): Promise<ForwardedLoopbackResponse> {
  const timeoutMs = options.timeoutMs ?? UPSTREAM_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      options.activeRequests?.delete(req);
      outcome();
    };
    const req = NodeHttp.request(
      options.targetUrl,
      {
        method: options.method,
        headers: options.headers,
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 502;
        const contentType = (
          Array.isArray(res.headers["content-type"])
            ? (res.headers["content-type"][0] ?? "")
            : (res.headers["content-type"] ?? "")
        )
          .trim()
          .toLowerCase();
        // CDP Fetch.fulfillRequest requires a finite buffer; 204 stops EventSource reconnect loops.
        if (contentType.startsWith("text/event-stream")) {
          res.destroy();
          finish(() =>
            resolve({
              status: 204,
              headers: [{ name: "cache-control", value: "no-store" }],
              body: Buffer.alloc(0),
            }),
          );
          return;
        }
        const rawLength = res.headers["content-length"];
        const declaredLength = typeof rawLength === "string" ? Number(rawLength) : Number.NaN;
        if (Number.isFinite(declaredLength) && declaredLength > maxResponseBytes) {
          res.destroy();
          finish(() => reject(new Error("Loopback preview response exceeded size limit.")));
          return;
        }
        if (options.method === "HEAD" || NULL_BODY_STATUSES.has(status)) {
          res.resume();
          res.once("end", () => {
            const headers = buildFulfillHeaders(res, {
              method: options.method,
              status,
              upstreamOrigin: options.upstreamOrigin,
              publicOrigin: options.publicOrigin,
              bodyLength: 0,
            });
            finish(() => resolve({ status, headers, body: Buffer.alloc(0) }));
          });
          res.once("error", (cause) => finish(() => reject(cause)));
          return;
        }
        const chunks: Array<Buffer> = [];
        let totalBytes = 0;
        res.on("data", (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes > maxResponseBytes) {
            res.destroy();
            finish(() => reject(new Error("Loopback preview response exceeded size limit.")));
            return;
          }
          chunks.push(chunk);
        });
        res.once("end", () => {
          const body = Buffer.concat(chunks, totalBytes);
          const headers = buildFulfillHeaders(res, {
            method: options.method,
            status,
            upstreamOrigin: options.upstreamOrigin,
            publicOrigin: options.publicOrigin,
            bodyLength: body.length,
          });
          finish(() => resolve({ status, headers, body }));
        });
        res.once("error", (cause) => finish(() => reject(cause)));
      },
    );
    options.activeRequests?.add(req);
    req.on("timeout", () => {
      const error = Object.assign(new Error("Loopback preview upstream timed out."), {
        code: "ERR_LOOPBACK_TIMEOUT",
      });
      req.destroy(error);
    });
    req.once("error", (cause) => finish(() => reject(cause)));
    if (options.body !== null && options.body.length > 0) {
      req.write(options.body);
    }
    req.end();
  });
}

const cdpFetchPatterns = (rules: ReadonlyArray<LoopbackRouteRule>) => {
  const seen = new Set<string>();
  const patterns: Array<{ readonly urlPattern: string; readonly requestStage: "Request" }> = [];
  for (const rule of rules) {
    for (const origin of rule.origins) {
      for (const prefix of rule.prefixes) {
        for (const urlPattern of [
          `${origin}${prefix}`,
          `${origin}${prefix}?*`,
          `${origin}${prefix}/*`,
        ]) {
          if (seen.has(urlPattern)) continue;
          seen.add(urlPattern);
          patterns.push({ urlPattern, requestStage: "Request" });
        }
      }
    }
  }
  return patterns;
};

interface CdpTargetInfo {
  readonly targetId?: string;
  readonly type?: string;
  readonly url?: string;
  readonly browserContextId?: string;
}

interface BrowserLoopbackState {
  readonly contexts: Set<BrowserContext>;
  readonly contextsById: Map<string, BrowserContext>;
  readonly registeredContexts: WeakSet<BrowserContext>;
}

const findFrameInitiatorUrl = (
  node: CdpFrameTreeNode | undefined,
  targetFrameId: string,
  useParentUrl: boolean,
  parentUrl?: string,
): string | undefined => {
  if (node === undefined) return undefined;
  const frameUrl = node.frame?.url;
  if (node.frame?.id === targetFrameId) {
    return useParentUrl ? (parentUrl ?? frameUrl) : frameUrl;
  }
  for (const child of node.childFrames ?? []) {
    const found = findFrameInitiatorUrl(child, targetFrameId, useParentUrl, frameUrl ?? parentUrl);
    if (found !== undefined) return found;
  }
  return undefined;
};

const readCdpFrameTree = async (cdp: CDPSession): Promise<CdpFrameTreeNode | undefined> => {
  const result = (await cdp.send("Page.getFrameTree").catch(() => undefined)) as
    | { readonly frameTree?: CdpFrameTreeNode }
    | undefined;
  return result?.frameTree;
};

const readCdpTargets = async (cdp: CDPSession): Promise<ReadonlyArray<CdpTargetInfo>> => {
  const result = (await cdp.send("Target.getTargets").catch(() => undefined)) as
    | { readonly targetInfos?: ReadonlyArray<CdpTargetInfo> }
    | undefined;
  return result?.targetInfos ?? [];
};

const readPageBrowserContextId = async (
  context: BrowserContext,
  page: Page,
): Promise<string | undefined> => {
  if (typeof context.newCDPSession !== "function") return undefined;
  const session = await context.newCDPSession(page).catch(() => undefined);
  if (session === undefined) return undefined;
  try {
    const result = (await session.send("Target.getTargetInfo").catch(() => undefined)) as
      | { readonly targetInfo?: CdpTargetInfo }
      | undefined;
    return result?.targetInfo?.browserContextId;
  } finally {
    await session.detach().catch(Function.constVoid);
  }
};

const resolveSubframeInitiatorUrlAcrossContexts = async (
  contexts: Iterable<BrowserContext>,
  frameId: string,
  useParentUrl: boolean,
): Promise<string | undefined> => {
  for (const context of contexts) {
    if (typeof context.pages !== "function" || typeof context.newCDPSession !== "function") {
      continue;
    }
    for (const page of context.pages()) {
      const session = await context.newCDPSession(page).catch(() => undefined);
      if (session === undefined) continue;
      try {
        const tree = await readCdpFrameTree(session);
        const found = findFrameInitiatorUrl(tree, frameId, useParentUrl);
        if (found !== undefined && found.length > 0) return found;
      } finally {
        await session.detach().catch(Function.constVoid);
      }
    }
  }
  return undefined;
};

export function makeRouter(rules: ReadonlyArray<LoopbackRouteRule>): LoopbackRouter {
  const installedBrowsers = new WeakMap<Browser, Promise<BrowserLoopbackState>>();
  const installedPages = new WeakMap<Page, Promise<void>>();
  const installedContexts = new WeakSet<BrowserContext>();
  const patterns = cdpFetchPatterns(rules);

  const handlePausedRequest = async (options: {
    readonly cdp: CDPSession;
    readonly context: BrowserContext | undefined;
    readonly event: CdpFetchRequestPausedEvent;
    readonly sourceHeaders: Record<string, string>;
    readonly requestContext: LoopbackRouteRequestContext;
    readonly activeRequests: Set<NodeHttp.ClientRequest>;
  }): Promise<void> => {
    const { cdp, context, event, sourceHeaders, requestContext, activeRequests } = options;
    const { requestId, request } = event;
    const method = request.method.toUpperCase();
    const match = matchLoopbackRoute(rules, request.url, requestContext);
    if (match._tag === "Bypass") {
      await cdp.send("Fetch.continueRequest", { requestId }).catch(Function.constVoid);
      return;
    }
    if (match._tag === "Forbidden") {
      await cdp
        .send("Fetch.fulfillRequest", {
          requestId,
          responseCode: 403,
          responsePhrase: "Forbidden",
          responseHeaders: [...FORBIDDEN_HEADERS],
          body: FORBIDDEN_BODY_BASE64,
        })
        .catch(Function.constVoid);
      return;
    }
    const body = readCdpPostBody(request);
    const cookieHeader =
      sourceHeaders.cookie === undefined && context !== undefined
        ? await readContextCookieHeader(
            context,
            request.url,
            isCrossSiteLoopbackRequest(match.publicOrigin, requestContext),
          )
        : undefined;
    const headers = buildForwardedRequestHeaders(sourceHeaders, {
      publicHost: match.publicHost,
      publicProtocol: match.publicProtocol,
      cookieHeader,
      bodyLength: body?.length ?? 0,
    });
    try {
      const response = await forwardLoopbackHttpRequest({
        targetUrl: match.targetUrl,
        method,
        headers,
        body,
        upstreamOrigin: match.rule.upstreamOrigin,
        publicOrigin: match.publicOrigin,
        activeRequests,
      });
      await cdp
        .send("Fetch.fulfillRequest", {
          requestId,
          responseCode: response.status,
          responsePhrase: NodeHttp.STATUS_CODES[response.status] ?? "OK",
          responseHeaders: [...response.headers],
          body: response.body.toString("base64"),
        })
        .catch(Function.constVoid);
    } catch (cause) {
      await cdp
        .send("Fetch.failRequest", {
          requestId,
          errorReason: mapCdpErrorReason(cause),
        })
        .catch(Function.constVoid);
    }
  };

  // Browser-level CDP Fetch intercepts all pages, popups (before their initial navigation
  // leaves Chromium), and HTTP 3xx redirect hops without per-page attachment races.
  const ensureBrowser = (browser: Browser): Promise<BrowserLoopbackState> => {
    const existing = installedBrowsers.get(browser);
    if (existing !== undefined) return existing;
    const pending = (async () => {
      const cdp: CDPSession = await browser.newBrowserCDPSession();
      const state: BrowserLoopbackState = {
        contexts: new Set<BrowserContext>(),
        contextsById: new Map<string, BrowserContext>(),
        registeredContexts: new WeakSet<BrowserContext>(),
      };
      const activeRequests = new Set<NodeHttp.ClientRequest>();
      const cleanup = () => {
        for (const req of activeRequests) req.destroy();
        activeRequests.clear();
      };
      if (typeof browser.once === "function") browser.once("disconnected", cleanup);
      cdp.on("close", cleanup);
      cdp.on("Fetch.requestPaused", (event: CdpFetchRequestPausedEvent) => {
        void (async () => {
          const sourceHeaders = lowercaseHeaders(event.request.headers);
          const method = event.request.method.toUpperCase();
          const missingOriginHeaders =
            sourceHeaders["sec-fetch-site"] === undefined &&
            sourceHeaders.origin === undefined &&
            sourceHeaders.referer === undefined;
          const needTargets =
            event.resourceType === "Document" || state.contexts.size > 1 || missingOriginHeaders;
          const targetInfos = needTargets ? await readCdpTargets(cdp) : [];
          const pageTarget =
            event.frameId !== undefined
              ? targetInfos.find((t) => t.type === "page" && t.targetId === event.frameId)
              : undefined;
          const matchedTarget =
            pageTarget ??
            (event.frameId !== undefined
              ? targetInfos.find((t) => t.targetId === event.frameId)
              : undefined);
          const ownerContext =
            (matchedTarget?.browserContextId !== undefined
              ? state.contextsById.get(matchedTarget.browserContextId)
              : undefined) ??
            (state.contexts.size === 1 ? state.contexts.values().next().value : undefined);
          const isTopLevelDocument = event.resourceType === "Document" && pageTarget !== undefined;
          let pageUrl: string | undefined;
          if (missingOriginHeaders) {
            if (pageTarget !== undefined) {
              pageUrl =
                pageTarget.url !== undefined && pageTarget.url.length > 0
                  ? pageTarget.url
                  : "about:blank";
            } else if (event.frameId !== undefined) {
              const candidateContexts =
                ownerContext !== undefined ? [ownerContext] : [...state.contexts];
              pageUrl = await resolveSubframeInitiatorUrlAcrossContexts(
                candidateContexts,
                event.frameId,
                event.resourceType === "Document",
              );
              if (pageUrl === undefined && ownerContext !== undefined) {
                pageUrl = ownerContext.pages()[0]?.url();
              }
            }
          }
          await handlePausedRequest({
            cdp,
            context: ownerContext,
            event,
            sourceHeaders,
            requestContext: {
              method,
              secFetchSite: sourceHeaders["sec-fetch-site"],
              secFetchDest: sourceHeaders["sec-fetch-dest"],
              origin: sourceHeaders.origin,
              referer: sourceHeaders.referer,
              pageUrl,
              isTopLevelDocument,
            },
            activeRequests,
          });
        })();
      });
      await cdp.send("Fetch.enable", { patterns });
      return state;
    })().catch((cause) => {
      if (installedBrowsers.get(browser) === pending) installedBrowsers.delete(browser);
      throw cause;
    });
    installedBrowsers.set(browser, pending);
    return pending;
  };

  // Fallback for mocked BrowserContext instances without browser.newBrowserCDPSession().
  const installPage = (context: BrowserContext, page: Page): Promise<void> => {
    if (rules.length === 0) return Promise.resolve();
    const existing = installedPages.get(page);
    if (existing !== undefined) return existing;
    const pending = (async () => {
      const cdp: CDPSession = await context.newCDPSession(page);
      const initialFrameTree = await readCdpFrameTree(cdp);
      const mainFrameId = initialFrameTree?.frame?.id;
      const activeRequests = new Set<NodeHttp.ClientRequest>();
      const cleanup = () => {
        for (const req of activeRequests) req.destroy();
        activeRequests.clear();
      };
      if (typeof page.once === "function") page.once("close", cleanup);
      cdp.on("close", cleanup);
      cdp.on("Fetch.requestPaused", (event: CdpFetchRequestPausedEvent) => {
        void (async () => {
          const sourceHeaders = lowercaseHeaders(event.request.headers);
          const method = event.request.method.toUpperCase();
          const isSubframe =
            mainFrameId !== undefined &&
            event.frameId !== undefined &&
            event.frameId !== mainFrameId;
          const isTopLevelDocument = event.resourceType === "Document" && !isSubframe;
          let pageUrl = typeof page.url === "function" ? page.url() : undefined;
          if (
            isSubframe &&
            sourceHeaders["sec-fetch-site"] === undefined &&
            sourceHeaders.origin === undefined &&
            sourceHeaders.referer === undefined &&
            event.frameId !== undefined
          ) {
            const tree = await readCdpFrameTree(cdp);
            const frameInitiator = findFrameInitiatorUrl(
              tree,
              event.frameId,
              event.resourceType === "Document",
            );
            if (frameInitiator !== undefined && frameInitiator.length > 0) {
              pageUrl = frameInitiator;
            }
          }
          await handlePausedRequest({
            cdp,
            context,
            event,
            sourceHeaders,
            requestContext: {
              method,
              secFetchSite: sourceHeaders["sec-fetch-site"],
              secFetchDest: sourceHeaders["sec-fetch-dest"],
              origin: sourceHeaders.origin,
              referer: sourceHeaders.referer,
              pageUrl,
              isTopLevelDocument,
            },
            activeRequests,
          });
        })();
      });
      await cdp.send("Fetch.enable", { patterns });
    })().catch((cause) => {
      if (installedPages.get(page) === pending) installedPages.delete(page);
      throw cause;
    });
    installedPages.set(page, pending);
    return pending;
  };

  const install = async (context: BrowserContext, page: Page): Promise<void> => {
    if (rules.length === 0) return;
    const browser = typeof context.browser === "function" ? context.browser() : null;
    if (browser !== null && typeof browser.newBrowserCDPSession === "function") {
      const state = await ensureBrowser(browser);
      if (!state.registeredContexts.has(context)) {
        state.registeredContexts.add(context);
        state.contexts.add(context);
        const browserContextId = await readPageBrowserContextId(context, page);
        if (browserContextId !== undefined) {
          state.contextsById.set(browserContextId, context);
        }
        if (typeof context.once === "function") {
          context.once("close", () => {
            state.contexts.delete(context);
            if (browserContextId !== undefined) {
              state.contextsById.delete(browserContextId);
            }
          });
        }
      }
      return;
    }
    if (!installedContexts.has(context)) {
      installedContexts.add(context);
      if (typeof context.on === "function") {
        context.on("page", (newPage) => {
          void installPage(context, newPage).catch(Function.constVoid);
        });
      }
    }
    await installPage(context, page);
  };

  return { rules, install };
}

export const make = Effect.fn("previewLoopbackRouting.make")(function* () {
  const env = yield* HostProcess.Environment;
  const config = yield* ServerConfig.ServerConfig;
  const parsed = parseLoopbackRouteRules(env[SERVER_BROWSER_LOOPBACK_ROUTES_ENV], {
    blockedPorts: parseBlockedPorts(env.T3CODE_PORT_PROXY_BLOCKED_PORTS),
    serverPort: config.port,
  });
  for (const warning of parsed.warnings) {
    yield* Effect.logWarning(warning);
  }
  return makeRouter(parsed.rules);
});
